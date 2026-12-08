package com.example.data.repository

import androidx.room.withTransaction
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.OutboxReconciliationEntity
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.security.WorkerMutationReadback
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Prepares a corrected, domain-typed replacement without applying any business
 * effect locally. The original outbox row and its immutable evidence are retained.
 *
 * The only way out of quarantine remains an exact authenticated Worker ACK, which
 * the sync coordinator links to this replacement in its existing Room transaction.
 */
class OutboxReplacementPreparationService(
    private val database: FanevaDatabase,
    private val now: () -> Long = System::currentTimeMillis,
    private val newUuid: () -> String = { UUID.randomUUID().toString() },
    private val workerSyncEnabled: Boolean = com.example.BuildConfig.WORKER_SYNC_ENABLED,
) {
    sealed interface Input {
        data class Sale(
            val saleId: String,
            val saleNumber: String,
            val storeId: String,
            val saleType: String,
            val customerId: String?,
            val paidAmountMga: Long,
            val paymentMethod: String,
            val items: List<SaleItem>,
        ) : Input

        data class SaleItem(val productId: String, val quantity: Int)

        data class Transfer(
            val transferId: String,
            val productId: String,
            val fromStoreId: String,
            val toStoreId: String,
            val quantity: Int,
            val reason: String,
        ) : Input

        data class StockSet(
            val productId: String,
            val storeId: String,
            val absoluteQuantity: Int,
        ) : Input

        data class DebtPayment(
            val customerId: String,
            val storeId: String,
            val amountMga: Long,
            val paymentMethod: String,
            val note: String,
        ) : Input
    }

    /** UI-safe draft shape: callers select local rows, never type server UUIDs. */
    sealed interface LocalInput {
        data class Sale(
            val saleId: String,
            val saleNumber: String,
            val storeId: String,
            val saleType: String,
            val customerLocalId: Long?,
            val paidAmountMga: Long,
            val paymentMethod: String,
            val items: List<LocalSaleItem>,
        ) : LocalInput
        data class LocalSaleItem(val productLocalId: Long, val quantity: Int)
        data class Transfer(
            val transferId: String,
            val productLocalId: Long,
            val fromStoreId: String,
            val toStoreId: String,
            val quantity: Int,
            val reason: String,
        ) : LocalInput
        data class StockSet(
            val productLocalId: Long,
            val storeId: String,
            val absoluteQuantity: Int,
        ) : LocalInput
        data class DebtPayment(
            val customerLocalId: Long,
            val storeId: String,
            val amountMga: Long,
            val paymentMethod: String,
            val note: String,
        ) : LocalInput
    }

    data class Prepared(
        val mutationId: String,
        val idempotencyKey: String,
        val entityType: String,
        val action: String,
    )

    /**
     * Resolves local selections through immutable, server-issued identity mappings.
     * Missing mappings fail closed; local numeric IDs are never serialized to Worker.
     */
    suspend fun prepareFromLocalIds(
        reconciliationId: String,
        readback: WorkerMutationReadback,
        session: UserSession,
        input: LocalInput,
    ): Prepared {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        require(session.role == UserRole.ADMIN) { "RECONCILIATION_ADMIN_REQUIRED" }
        require(session.id.isNotBlank()) { "RECONCILIATION_ACTOR_REQUIRED" }
        suspend fun productId(localId: Long): String {
            require(localId > 0L) { "REPLACEMENT_LOCAL_PRODUCT_ID_INVALID" }
            return database.remoteEntityIdentityDao()
                .getByLocalId(com.example.data.local.entity.RemoteEntityIdentityEntity.PRODUCT, localId)
                ?.serverId ?: error("REPLACEMENT_PRODUCT_SERVER_ID_MISSING")
        }
        suspend fun customerId(localId: Long): String {
            require(localId > 0L) { "REPLACEMENT_LOCAL_CUSTOMER_ID_INVALID" }
            return database.remoteEntityIdentityDao()
                .getByLocalId(com.example.data.local.entity.RemoteEntityIdentityEntity.CUSTOMER, localId)
                ?.serverId ?: error("REPLACEMENT_CUSTOMER_SERVER_ID_MISSING")
        }
        val resolved = when (input) {
            is LocalInput.Sale -> Input.Sale(
                saleId = input.saleId,
                saleNumber = input.saleNumber,
                storeId = input.storeId,
                saleType = input.saleType,
                customerId = input.customerLocalId?.let { customerId(it) },
                paidAmountMga = input.paidAmountMga,
                paymentMethod = input.paymentMethod,
                items = input.items.map { Input.SaleItem(productId(it.productLocalId), it.quantity) },
            )
            is LocalInput.Transfer -> Input.Transfer(
                transferId = input.transferId,
                productId = productId(input.productLocalId),
                fromStoreId = input.fromStoreId,
                toStoreId = input.toStoreId,
                quantity = input.quantity,
                reason = input.reason,
            )
            is LocalInput.StockSet -> Input.StockSet(
                productId = productId(input.productLocalId),
                storeId = input.storeId,
                absoluteQuantity = input.absoluteQuantity,
            )
            is LocalInput.DebtPayment -> Input.DebtPayment(
                customerId = customerId(input.customerLocalId),
                storeId = input.storeId,
                amountMga = input.amountMga,
                paymentMethod = input.paymentMethod,
                note = input.note,
            )
        }
        return prepare(reconciliationId, readback, session, resolved)
    }

    suspend fun prepare(
        reconciliationId: String,
        readback: WorkerMutationReadback,
        session: UserSession,
        input: Input,
    ): Prepared {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        require(session.role == UserRole.ADMIN) { "RECONCILIATION_ADMIN_REQUIRED" }
        require(session.id.isNotBlank()) { "RECONCILIATION_ACTOR_REQUIRED" }
        require(session.allowedStoreIds.isNotEmpty() &&
            session.allowedStoreIds.all { it in STORES }) { "RECONCILIATION_STORE_GRANTS_INVALID" }

        val mutationId = newUuid().normalizedUuid("REPLACEMENT_MUTATION_ID_INVALID")
        val idempotencyKey = newUuid().normalizedUuid("REPLACEMENT_IDEMPOTENCY_KEY_INVALID")
        require(mutationId != idempotencyKey) { "REPLACEMENT_IDENTIFIERS_MUST_DIFFER" }

        val draft = buildDraft(input, mutationId, idempotencyKey, session)
        // Reuse the exact production protocol adapter as a final schema and
        // domain validation gate. No legacy payload is copied into the replacement.
        WorkerV1BusinessMutationAdapter.toMutation(draft)

        return database.withTransaction {
            val cursor = database.syncCursorDao().getCursor()
                ?: error("WORKER_SYNC_CURSOR_REQUIRED")
            require(cursor.isSimulatedOnline) { "WORKER_READBACK_BLOCKED_OFFLINE" }
            val dao = database.outboxReconciliationDao()
            val record: OutboxReconciliationEntity =
                dao.getOpenRecords().firstOrNull { it.reconciliationId == reconciliationId }
                    ?: error("RECONCILIATION_RECORD_NOT_OPEN")

            require(draft.entityType == record.originalEntityType &&
                draft.action == record.originalAction) {
                "RECONCILIATION_REPLACEMENT_DOMAIN_MISMATCH"
            }

            require(mutationId != record.originalMutationId &&
                mutationId != record.originalIdempotencyKey &&
                idempotencyKey != record.originalMutationId &&
                idempotencyKey != record.originalIdempotencyKey) {
                "REPLACEMENT_IDENTIFIERS_OVERLAP_ORIGINAL"
            }
            require(record.state == "OPEN" &&
                record.replacementMutationId == null &&
                record.replacementIdempotencyKey == null) {
                "RECONCILIATION_REPLACEMENT_ALREADY_PREPARED"
            }
            require(record.originalStatus == "REJECTED" || record.originalStatus == "CONFLICT") {
                "RECONCILIATION_ORIGINAL_STATUS_INVALID"
            }
            require(readback.idempotencyKey == record.originalIdempotencyKey &&
                readback.entityType == record.originalEntityType &&
                readback.action == record.originalAction) {
                "RECONCILIATION_READBACK_ORIGINAL_MISMATCH"
            }
            require(readback.status != "APPLIED") { "RECONCILIATION_ALREADY_APPLIED_NO_REPLACEMENT" }
            require(readback.status == record.originalStatus &&
                readback.error == record.originalLastError) {
                "RECONCILIATION_READBACK_OUTCOME_MISMATCH"
            }
            val observedAt = readback.observedAtMs
            val currentTime = now()
            require(observedAt <= currentTime + MAX_FUTURE_CLOCK_SKEW_MS &&
                currentTime - observedAt <= MAX_READBACK_AGE_MS) {
                "RECONCILIATION_READBACK_STALE"
            }
            require(draftStores(draft).all { it in session.allowedStoreIds }) {
                "RECONCILIATION_STORE_OUT_OF_SCOPE"
            }

            // INSERT + attach are atomic. Any duplicate identifier, race, or DAO
            // failure rolls back both writes; no business tables are touched here.
            database.pendingSyncDao().insertOperation(draft)
            val attached = dao.attachReplacement(
                reconciliationId = record.reconciliationId,
                replacementMutationId = mutationId,
                replacementIdempotencyKey = idempotencyKey,
            )
            require(attached == 1) { "RECONCILIATION_REPLACEMENT_ATTACH_RACE" }
            Prepared(mutationId, idempotencyKey, draft.entityType, draft.action)
        }
    }

    private fun buildDraft(
        input: Input,
        mutationId: String,
        idempotencyKey: String,
        session: UserSession,
    ): PendingSyncOperationEntity {
        val payload = JSONObject()
        val (entityType, action) = when (input) {
            is Input.Sale -> {
                input.saleId.normalizedUuid("SALE_ID_INVALID")
                require(input.saleNumber.isNotBlank() && input.saleNumber.length <= 80) { "SALE_NUMBER_INVALID" }
                require(input.storeId in STORES && input.storeId in session.allowedStoreIds) { "SALE_STORE_OUT_OF_SCOPE" }
                require(input.saleType == "CASH" || input.saleType == "CREDIT") { "SALE_TYPE_INVALID" }
                require(input.paidAmountMga in 0L..MAX_SAFE_INTEGER) { "SALE_PAID_AMOUNT_INVALID" }
                require(input.paymentMethod in PAYMENT_METHODS) { "PAYMENT_METHOD_INVALID" }
                require(input.items.size in 1..200) { "SALE_ITEMS_INVALID" }
                if (input.saleType == "CREDIT") {
                    require(!input.customerId.isNullOrBlank()) { "SALE_CUSTOMER_REQUIRED" }
                }
                input.customerId?.normalizedUuid("CUSTOMER_ID_INVALID")
                val items = JSONArray()
                input.items.forEach { item ->
                    items.put(JSONObject()
                        .put("productId", item.productId.normalizedUuid("PRODUCT_ID_INVALID"))
                        .put("qty", item.quantity.also { require(it > 0) { "SALE_QUANTITY_INVALID" } }))
                }
                payload.put("saleId", input.saleId)
                    .put("saleNumber", input.saleNumber.trim())
                    .put("storeId", input.storeId)
                    .put("saleType", input.saleType)
                    .put("customerId", input.customerId ?: JSONObject.NULL)
                    .put("paidAmount", input.paidAmountMga)
                    .put("paymentMethod", input.paymentMethod)
                    .put("items", items)
                "SALE" to "CREATE"
            }
            is Input.Transfer -> {
                input.transferId.normalizedUuid("TRANSFER_ID_INVALID")
                input.productId.normalizedUuid("PRODUCT_ID_INVALID")
                require(input.fromStoreId in STORES && input.toStoreId in STORES &&
                    input.fromStoreId != input.toStoreId) { "TRANSFER_STORE_INVALID" }
                require(input.quantity > 0) { "TRANSFER_QUANTITY_INVALID" }
                require(input.reason.length <= 500) { "TRANSFER_REASON_INVALID" }
                payload.put("transferId", input.transferId)
                    .put("productId", input.productId)
                    .put("fromStoreId", input.fromStoreId)
                    .put("toStoreId", input.toStoreId)
                    .put("quantity", input.quantity)
                    .put("reason", input.reason.trim())
                "TRANSFER" to "CREATE"
            }
            is Input.StockSet -> {
                input.productId.normalizedUuid("PRODUCT_ID_INVALID")
                require(input.storeId in STORES && input.absoluteQuantity >= 0) { "STOCK_SET_INVALID" }
                payload.put("productId", input.productId)
                    .put("storeId", input.storeId)
                    .put("quantity", input.absoluteQuantity)
                "STOCK" to "SET"
            }
            is Input.DebtPayment -> {
                input.customerId.normalizedUuid("CUSTOMER_ID_INVALID")
                require(input.storeId in STORES) { "DEBT_PAYMENT_STORE_INVALID" }
                require(input.amountMga in 1L..MAX_SAFE_INTEGER) { "DEBT_PAYMENT_AMOUNT_INVALID" }
                require(input.paymentMethod in PAYMENT_METHODS) { "PAYMENT_METHOD_INVALID" }
                require(input.note.length <= 500) { "DEBT_PAYMENT_NOTE_INVALID" }
                payload.put("customerId", input.customerId)
                    .put("storeId", input.storeId)
                    .put("amountMga", input.amountMga)
                    .put("paymentMethod", input.paymentMethod)
                    .put("note", input.note.trim())
                "DEBT_PAYMENT" to "CREATE"
            }
        }
        return PendingSyncOperationEntity(
            mutationId = mutationId,
            entityType = entityType,
            action = action,
            payloadJson = payload.toString(),
            idempotencyKey = idempotencyKey,
            status = "PENDING",
            retryCount = 0,
            lastError = null,
            createdAt = now(),
            syncedAt = null,
        )
    }

    private fun draftStores(draft: PendingSyncOperationEntity): Set<String> {
        val payload = JSONObject(draft.payloadJson)
        return when (draft.entityType) {
            "SALE", "DEBT_PAYMENT", "STOCK" -> setOf(payload.getString("storeId"))
            "TRANSFER" -> setOf(payload.getString("fromStoreId"), payload.getString("toStoreId"))
            else -> error("REPLACEMENT_ENTITY_UNSUPPORTED")
        }
    }

    private fun String.normalizedUuid(errorCode: String): String {
        require(UUID_PATTERN.matches(this)) { errorCode }
        return this.lowercase()
    }

    companion object {
        private val STORES = setOf("A1", "A2", "A3", "A4", "A5")
        private val PAYMENT_METHODS = setOf("ESPECES", "MVOLA", "AIRTEL_MONEY", "ORANGE_MONEY", "CHEQUE", "VIREMENT", "CASH", "BANK", "OTHER")
        private val UUID_PATTERN = Regex("(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
        private const val MAX_READBACK_AGE_MS = 120_000L
        private const val MAX_FUTURE_CLOCK_SKEW_MS = 30_000L
    }
}
