package com.example.data.local.entity

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "products",
    indices = [Index(value = ["code"], unique = true)]
)
data class ProductEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val code: String,
    val name: String,
    val category: String,
    val purchasePrice: Double, // Donnée confidentielle - masquée pour les vendeurs
    val sellingPrice: Double,
    val minStockAlert: Int = 5,
    val unit: String = "Pcs",
    val barcode: String = "",
    val isActive: Boolean = true,
    val createdAt: Long = System.currentTimeMillis()
)

@Entity(
    tableName = "store_stocks",
    primaryKeys = ["storeId", "productId"],
    indices = [Index(value = ["productId"])]
)
data class StoreStockEntity(
    val storeId: String, // "A1", "A2", "A3", "A4", "A5"
    val productId: Long,
    val quantity: Int, // Règle stricte: doit toujours être >= 0
    val lastUpdated: Long = System.currentTimeMillis()
)


@Entity(
    tableName = "customer_store_accounts",
    primaryKeys = ["customerId", "storeId"],
    indices = [Index(value = ["storeId", "status"])]
)
data class CustomerStoreAccountEntity(
    val customerId: Long,
    val storeId: String,
    val creditLimitMga: Long,
    @ColumnInfo(defaultValue = "'ACTIVE'") val status: String = "ACTIVE",
    @ColumnInfo(defaultValue = "1") val version: Int = 1,
    val createdAt: Long = System.currentTimeMillis(),
    val updatedAt: Long = System.currentTimeMillis()
)

/** Read model: one global customer projected into one authorized store account. */
data class CustomerStoreAccountView(
    val id: Long,
    val name: String,
    val phone: String,
    val address: String,
    val creditLimit: Double,
    val currentDebt: Double,
    val unassignedLegacyDebt: Double,
    val createdAt: Long,
    val storeId: String?
)

@Entity(tableName = "customers")
data class CustomerEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val name: String,
    val phone: String,
    val address: String,
    val creditLimit: Double,
    val currentDebt: Double = 0.0,
    val createdAt: Long = System.currentTimeMillis()
)

@Entity(
    tableName = "sales",
    indices = [
        Index(value = ["idempotencyKey"], unique = true),
        Index(value = ["saleNumber"], unique = true),
        Index(value = ["storeId"]),
        Index(value = ["customerId"])
    ]
)
data class SaleEntity(
    @PrimaryKey val id: String, // UUID v4 unique
    val saleNumber: String,
    val storeId: String, // A1..A5
    val customerId: Long? = null,
    val customerName: String? = null,
    val sellerId: String,
    val sellerName: String,
    val saleType: String, // "CASH", "CREDIT"
    val totalAmount: Double,
    val paidAmount: Double,
    val remainingAmount: Double,
    val paymentMethod: String,
    val status: String = "COMPLETED", // "COMPLETED", "CANCELLED"
    val idempotencyKey: String, // Déduplication stricte lors des retries
    val createdAt: Long = System.currentTimeMillis()
)

@Entity(
    tableName = "sale_items",
    indices = [Index(value = ["saleId"])]
)
data class SaleItemEntity(
    @PrimaryKey val id: String,
    val saleId: String,
    val productId: Long,
    val productCode: String,
    val productName: String,
    val unitPrice: Double,
    val quantity: Int,
    val total: Double
)

@Entity(
    tableName = "stock_movements",
    indices = [Index(value = ["productId"]), Index(value = ["referenceId"])]
)
data class StockMovementEntity(
    @PrimaryKey val id: String,
    val movementNumber: String,
    val productId: Long,
    val productName: String,
    val fromStoreId: String? = null,
    val toStoreId: String? = null,
    val quantity: Int,
    val movementType: String, // "VENTE", "TRANSFERT", "ENTREE", "AJUSTEMENT"
    val referenceId: String,
    val reason: String,
    val performedBy: String,
    val createdAt: Long = System.currentTimeMillis()
)

@Entity(
    tableName = "debt_payments",
    indices = [Index(value = ["customerId"]), Index(value = ["idempotencyKey"], unique = true), Index(value = ["storeId", "customerId", "createdAt"])]
)
data class DebtPaymentEntity(
    @PrimaryKey val id: String,
    val customerId: Long,
    val customerName: String,
    val amountPaid: Double,
    val paymentMethod: String,
    val note: String,
    val receiptNumber: String,
    val idempotencyKey: String,
    val createdAt: Long = System.currentTimeMillis(),
    /** NULL only for legacy payments whose store attribution is unknown. */
    val storeId: String? = null
)

@Entity(
    tableName = "pending_sync_operations",
    indices = [Index(value = ["idempotencyKey"], unique = true), Index(value = ["status"])]
)
data class PendingSyncOperationEntity(
    @PrimaryKey val mutationId: String,
    val entityType: String, // "SALE", "TRANSFER", "CUSTOMER", "CUSTOMER_ACCOUNT", "DEBT_PAYMENT", "STOCK_ADJUSTMENT"
    val action: String, // "CREATE", "UPDATE", "UPSERT", "SET"
    val payloadJson: String,
    val idempotencyKey: String,
    val status: String = "PENDING", // PENDING/SYNCING/SYNCED/FAILED/CONFLICT/REJECTED/BLOCKED_LEGACY_V2
    val retryCount: Int = 0,
    val lastError: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
    val syncedAt: Long? = null
)

@Entity(tableName = "sync_cursor")
data class SyncCursorEntity(
    @PrimaryKey val id: Int = 1,
    val lastCursor: Long = 0L,
    val stagingApiUrl: String = "",
    val isSimulatedOnline: Boolean = true,
    val lastSyncTimestamp: Long = 0L,
    @ColumnInfo(defaultValue = "1") val protocolVersion: Int = 1,
    @ColumnInfo(defaultValue = "0") val bootstrapCompleted: Boolean = false
)

@Entity(tableName = "user_preferences")
data class UserPreferenceEntity(
    @PrimaryKey val id: Int = 1,
    val activeRole: String = "ADMIN", // "ADMIN", "GERANT", "VENDEUR"
    val activeStoreId: String = "A1", // A1..A5
    val operatorName: String = "Harilala R. (Admin)",
    val activeTransferIdempotencyKey: String? = null
)

@Entity(
    tableName = "transfer_requests",
    indices = [Index(value = ["status"])]
)
data class TransferRequestEntity(
    @PrimaryKey val idempotencyKey: String,
    val productId: Long,
    val productName: String,
    val fromStoreId: String,
    val toStoreId: String,
    val quantity: Int,
    val operatorName: String,
    val reason: String,
    val status: String,
    val createdAt: Long,
    val completedAt: Long?
)

 
/**
 * Durable audit ledger for a quarantined outbox mutation.
 * Original mutation evidence is copied once and has no DAO update method.
 */
@Entity(
    tableName = "outbox_reconciliation_records",
    indices = [
        Index(value = ["originalMutationId"], unique = true),
        Index(value = ["replacementMutationId"], unique = true),
        Index(value = ["replacementIdempotencyKey"], unique = true),
        Index(value = ["state"])
    ]
)
data class OutboxReconciliationEntity(
    @PrimaryKey val reconciliationId: String,
    val originalMutationId: String,
    val originalEntityType: String,
    val originalAction: String,
    val originalPayloadJson: String,
    val originalIdempotencyKey: String,
    val originalStatus: String,
    val originalLastError: String?,
    val originalCreatedAt: Long,
    val state: String = "OPEN",
    val replacementMutationId: String? = null,
    val replacementIdempotencyKey: String? = null,
    val openedByUserId: String,
    val openedByRole: String,
    val openedReason: String,
    val openedAt: Long,
    val resolvedByUserId: String? = null,
    val resolvedByRole: String? = null,
    val resolutionReason: String? = null,
    val resolutionEvidenceJson: String? = null,
    val evidenceCursor: Long? = null,
    val resolvedAt: Long? = null
)
