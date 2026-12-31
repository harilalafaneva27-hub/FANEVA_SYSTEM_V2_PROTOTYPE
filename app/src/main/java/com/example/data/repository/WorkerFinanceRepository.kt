package com.example.data.repository

import android.content.Context
import com.example.data.security.DeviceRequestSigner
import com.example.data.security.WorkerSessionStore
import com.example.data.local.dao.ProductDao
import com.example.data.local.entity.ProductEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.UUID
import java.util.concurrent.TimeUnit

data class FinancialAccountRow(
    val accountId: String,
    val storeId: String,
    val accountType: String,
    val accountName: String,
    val status: String,
    val balanceMga: Long,
    val openingBalanceStatus: String,
    val openingBalanceMga: Long,
    val openingBalanceReason: String,
    val version: Int,
)

data class SupplierBalanceRow(
    val supplierId: String,
    val displayName: String,
    val phone: String,
    val status: String,
    val purchasedMga: Long,
    val paidMga: Long,
    val outstandingMga: Long,
)

data class PurchaseLineRow(
    val productName: String,
    val quantity: Int,
    val lineTotalMga: Long,
)

data class PurchaseRow(
    val purchaseId: String,
    val purchaseNumber: String,
    val storeId: String,
    val supplierName: String,
    val totalMga: Long,
    val paidMga: Long,
    val outstandingMga: Long,
    val lines: List<PurchaseLineRow>,
)

data class LocalPurchaseLineInput(val localProductId: Long, val quantity: Int, val unitCostMga: Long)


data class DailyClosingRow(
    val sessionId: String,
    val storeId: String,
    val accountId: String,
    val businessDate: String,
    val status: String,
    val openingBalanceMga: Long,
    val openingStatus: String,
    val openingCountedBalanceMga: Long?,
    val openingDifferenceMga: Long?,
    val expectedBalanceMga: Long,
    val countedBalanceMga: Long?,
    val differenceMga: Long?,
    val noMovementConfirmed: Boolean,
    val closingReason: String,
    val correctionReason: String,
    val version: Int,
    val accountName: String,
    val accountType: String,
)

data class DailyReopenRequestRow(
    val requestId: String,
    val originalSessionId: String,
    val requestedBy: String,
    val reason: String,
    val createdAt: Long,
    val storeId: String,
    val accountId: String,
    val businessDate: String,
)

data class DailyClosingSnapshot(
    val businessDate: String,
    val sessions: List<DailyClosingRow>,
    val reopenRequests: List<DailyReopenRequestRow>,
    val blockedAccounts: List<String>,
)


data class FinanceExpenseCategoryRow(val storeId: String, val category: String, val amountMga: Long, val operationCount: Int)
data class FinancePaymentMethodRow(
    val storeId: String, val transactionType: String, val direction: String,
    val paymentMethod: String, val paymentCategory: String, val amountMga: Long, val operationCount: Int,
)
data class FinanceAccountBalanceRow(
    val storeId: String, val accountType: String, val accountName: String,
    val status: String, val balanceMga: Long, val openingBalanceStatus: String, val openingBalanceMga: Long,
)

data class FinanceDashboardReport(
    val fromDate: String,
    val toDate: String,
    val receiptsMga: Long,
    val operatingOutflowsMga: Long,
    val adjustmentsInMga: Long,
    val adjustmentsOutMga: Long,
    val transferInMga: Long,
    val transferOutMga: Long,
    val supplierOutstandingMga: Long,
    val customerReceivablesMga: Long,
    val pendingDailyClosings: Int,
    val expenseBreakdown: List<FinanceExpenseCategoryRow>,
    val paymentMethodBreakdown: List<FinancePaymentMethodRow> = emptyList(),
    val accountBalances: List<FinanceAccountBalanceRow> = emptyList(),
)

data class FinanceReadSnapshot(
    val accounts: List<FinancialAccountRow>,
    val suppliers: List<SupplierBalanceRow>,
    val purchases: List<PurchaseRow>,
)

/**
 * Server-authoritative Cash Flow reads. All requests use the existing encrypted
 * Worker session and hardware-backed device signature; no finance data is
 * written to Room or the general business Outbox.
 */
class WorkerFinanceRepository(
    context: Context,
    private val baseUrl: String,
    private val identityMappings: RemoteIdentityMappingStore? = null,
    private val productDao: ProductDao? = null,
    private val signer: DeviceRequestSigner = DeviceRequestSigner(),
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build(),
) {
    private val sessions = WorkerSessionStore(context.applicationContext)
    private val mediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun readSnapshot(storeId: String, allowedStoreIds: Set<String>): FinanceReadSnapshot {
        require(storeId in allowedStoreIds) { "STORE_ACCESS_DENIED" }
        require(allowedStoreIds.isNotEmpty() && allowedStoreIds.all { it.matches(Regex("A[1-5]")) }) {
            "STORE_SCOPE_INVALID"
        }
        val accountsResponse = post("/v1/finance/accounts", JSONObject().put("storeId", storeId))
        val suppliersBody = JSONObject().put("storeIds", JSONArray().also { array ->
            allowedStoreIds.sorted().forEach(array::put)
        })
        val suppliersResponse = post("/v1/suppliers/read", suppliersBody)
        val purchasesResponse = post(
            "/v1/purchases/read",
            JSONObject().put("storeId", storeId).put("limit", 50),
        )
        return FinanceReadSnapshot(
            accounts = parseAccounts(accountsResponse, storeId),
            suppliers = parseSuppliers(suppliersResponse, allowedStoreIds),
            purchases = parsePurchases(purchasesResponse, storeId),
        )
    }




    suspend fun readDashboardReport(
        storeIds: Set<String>, fromDate: String? = null, toDate: String? = null,
    ): FinanceDashboardReport {
        require(storeIds.isNotEmpty() && storeIds.size <= 5 && storeIds.all { it.matches(Regex("A[1-5]")) }) {
            "FINANCIAL_REPORT_STORE_SCOPE_INVALID"
        }
        val request = JSONObject().put("storeIds",
            JSONArray().also { array -> storeIds.sorted().forEach(array::put) })
        if (fromDate != null) request.put("fromDate", fromDate)
        if (toDate != null) request.put("toDate", toDate)
        val response = post("/v1/finance/dashboard-report", request)
        require(response.optInt("protocolVersion", -1) == 1 &&
            response.optString("timezone") == "Africa/Antananarivo") {
            "FINANCIAL_REPORT_PROTOCOL_INVALID"
        }
        val returnedStores = response.optJSONArray("storeIds") ?: error("FINANCIAL_REPORT_STORE_SCOPE_MISSING")
        require((0 until returnedStores.length()).map { returnedStores.getString(it) }.toSet() == storeIds) {
            "FINANCIAL_REPORT_STORE_SCOPE_MISMATCH"
        }
        val period = response.optJSONObject("period") ?: error("FINANCIAL_REPORT_PERIOD_MISSING")
        val fromDate = period.getString("fromDate")
        val toDate = period.getString("toDate")
        val cashFlow = response.optJSONArray("cashFlow") ?: JSONArray()
        var receipts = 0L
        var outflows = 0L
        var adjustmentIn = 0L
        var adjustmentOut = 0L
        var transferIn = 0L
        var transferOut = 0L
        for (index in 0 until cashFlow.length()) {
            val row = cashFlow.getJSONObject(index)
            require(row.getString("store_id") in storeIds) { "FINANCIAL_REPORT_ROW_STORE_MISMATCH" }
            receipts = Math.addExact(receipts, safeMga(row, "receipts_mga"))
            outflows = Math.addExact(outflows, safeMga(row, "operating_outflows_mga"))
            adjustmentIn = Math.addExact(adjustmentIn, safeMga(row, "adjustments_in_mga"))
            adjustmentOut = Math.addExact(adjustmentOut, safeMga(row, "adjustments_out_mga"))
            transferIn = Math.addExact(transferIn, safeMga(row, "transfer_in_mga"))
            transferOut = Math.addExact(transferOut, safeMga(row, "transfer_out_mga"))
        }
        val expenseRows = response.optJSONArray("expenseBreakdown") ?: JSONArray()
        val expenses = (0 until expenseRows.length()).map { index ->
            val row = expenseRows.getJSONObject(index)
            val rowStore = row.getString("store_id")
            require(rowStore in storeIds) { "FINANCIAL_REPORT_EXPENSE_STORE_MISMATCH" }
            FinanceExpenseCategoryRow(rowStore, row.getString("category"), safeMga(row, "amount_mga"),
                row.optInt("operation_count", 0).also { require(it >= 0) { "FINANCIAL_REPORT_COUNT_INVALID" } })
        }
        val supplierRows = response.optJSONArray("supplierBalances") ?: JSONArray()
        var supplierOutstanding = 0L
        for (index in 0 until supplierRows.length()) {
            val row = supplierRows.getJSONObject(index)
            require(row.getString("store_id") in storeIds) { "FINANCIAL_REPORT_SUPPLIER_STORE_MISMATCH" }
            supplierOutstanding = Math.addExact(supplierOutstanding, safeMga(row, "outstanding_mga"))
        }
        val customerRows = response.optJSONArray("customerReceivables") ?: JSONArray()
        var customerReceivables = 0L
        for (index in 0 until customerRows.length()) {
            val row = customerRows.getJSONObject(index)
            require(row.getString("store_id") in storeIds) { "FINANCIAL_REPORT_CUSTOMER_STORE_MISMATCH" }
            customerReceivables = Math.addExact(customerReceivables, safeMga(row, "receivable_mga", allowNegative = true))
        }
        val closingRows = response.optJSONArray("dailyClosings") ?: JSONArray()
        var pendingClosings = 0
        for (index in 0 until closingRows.length()) {
            val row = closingRows.getJSONObject(index)
            require(row.getString("store_id") in storeIds) { "FINANCIAL_REPORT_CLOSING_STORE_MISMATCH" }
            if (row.getString("status") != "APPROVED") pendingClosings = Math.addExact(pendingClosings, row.optInt("session_count", 0))
        }
        require(pendingClosings >= 0) { "FINANCIAL_REPORT_COUNT_INVALID" }
        val accountRows = response.optJSONArray("accounts") ?: JSONArray()
        val accountBalances = (0 until accountRows.length()).map { index ->
            val row = accountRows.getJSONObject(index)
            val rowStore = row.getString("store_id")
            require(rowStore in storeIds) { "FINANCIAL_REPORT_ACCOUNT_STORE_MISMATCH" }
            FinanceAccountBalanceRow(rowStore, row.getString("account_type"), row.getString("account_name"),
                row.getString("status"), safeMga(row, "balance_mga"),
                row.optString("opening_balance_status"), safeMga(row, "opening_balance_mga"))
        }
        val methodRows = response.optJSONArray("paymentMethodBreakdown") ?: JSONArray()
        val paymentMethods = (0 until methodRows.length()).map { index ->
            val row = methodRows.getJSONObject(index)
            val rowStore = row.getString("store_id")
            require(rowStore in storeIds) { "FINANCIAL_REPORT_PAYMENT_STORE_MISMATCH" }
            val method = row.getString("payment_method")
            require(method in setOf("CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","BANK","OTHER")) {
                "FINANCIAL_REPORT_PAYMENT_METHOD_INVALID"
            }
            FinancePaymentMethodRow(rowStore, row.getString("transaction_type"), row.getString("direction"),
                method, row.getString("payment_category"), safeMga(row, "amount_mga"),
                row.optInt("operation_count", 0).also { require(it >= 0) { "FINANCIAL_REPORT_COUNT_INVALID" } })
        }
        return FinanceDashboardReport(fromDate, toDate, receipts, outflows, adjustmentIn, adjustmentOut,
            transferIn, transferOut, supplierOutstanding, customerReceivables, pendingClosings, expenses,
            paymentMethods, accountBalances)
    }

    suspend fun createFinancialAccount(storeId: String, accountType: String, accountName: String, accountId: String = UUID.randomUUID().toString()): String {
        require(storeId.matches(Regex("A[1-5]"))) { "FINANCIAL_ACCOUNT_STORE_INVALID" }
        require(accountType in setOf("CASH", "MVOLA", "ORANGE_MONEY", "AIRTEL_MONEY", "BANK", "OTHER")) {
            "FINANCIAL_ACCOUNT_TYPE_INVALID"
        }
        require(accountName.trim().isNotEmpty() && accountName.trim().length <= 120) {
            "FINANCIAL_ACCOUNT_NAME_INVALID"
        }
        require(accountId.isCanonicalUuid()) { "FINANCIAL_ACCOUNT_ID_INVALID" }
        val response = post("/v1/finance/accounts/manage", JSONObject()
            .put("action", "CREATE").put("accountId", accountId).put("storeId", storeId)
            .put("accountType", accountType).put("accountName", accountName.trim())
            .put("expectedVersion", 0))
        require(response.optString("status") == "CREATED" &&
            response.optString("accountId") == accountId &&
            response.optString("openingBalanceStatus") in setOf("PENDING_ADMIN", "SET")) {
            "FINANCIAL_ACCOUNT_CREATE_RESPONSE_INVALID"
        }
        return accountId
    }

    suspend fun renameFinancialAccount(accountId: String, storeId: String, accountName: String, expectedVersion: Int) {
        require(accountId.isCanonicalUuid() && storeId.matches(Regex("A[1-5]"))) {
            "FINANCIAL_ACCOUNT_ID_INVALID"
        }
        require(accountName.trim().isNotEmpty() && accountName.trim().length <= 120 && expectedVersion >= 1) {
            "FINANCIAL_ACCOUNT_RENAME_INPUT_INVALID"
        }
        val response = post("/v1/finance/accounts/manage", JSONObject()
            .put("action", "RENAME").put("accountId", accountId).put("storeId", storeId)
            .put("accountName", accountName.trim()).put("expectedVersion", expectedVersion))
        require(response.optString("status") == "UPDATED" &&
            response.optString("accountId") == accountId &&
            response.optInt("version", -1) == expectedVersion + 1) {
            "FINANCIAL_ACCOUNT_RENAME_RESPONSE_INVALID"
        }
    }

    suspend fun deactivateFinancialAccount(accountId: String, storeId: String, expectedVersion: Int) {
        require(accountId.isCanonicalUuid() && storeId.matches(Regex("A[1-5]")) && expectedVersion >= 1) {
            "FINANCIAL_ACCOUNT_DEACTIVATE_INPUT_INVALID"
        }
        val response = post("/v1/finance/accounts/manage", JSONObject()
            .put("action", "DEACTIVATE").put("accountId", accountId).put("storeId", storeId)
            .put("expectedVersion", expectedVersion))
        require(response.optString("status") == "DEACTIVATED" &&
            response.optString("accountId") == accountId &&
            response.optInt("version", -1) == expectedVersion + 1) {
            "FINANCIAL_ACCOUNT_DEACTIVATE_RESPONSE_INVALID"
        }
    }

    suspend fun setFinancialAccountOpeningBalance(
        accountId: String, storeId: String, amountMga: Long, reason: String, idempotencyKey: String, expectedVersion: Int,
    ) {
        require(accountId.isCanonicalUuid() && storeId.matches(Regex("A[1-5]"))) { "FINANCIAL_ACCOUNT_ID_INVALID" }
        require(amountMga in 0..9_007_199_254_740_991L) { "FINANCIAL_ACCOUNT_OPENING_AMOUNT_INVALID" }
        require(reason.isNotBlank() && reason.length <= 500 && idempotencyKey.isCanonicalUuid()) {
            "FINANCIAL_ACCOUNT_OPENING_INPUT_INVALID"
        }
        val response = post("/v1/finance/accounts/opening-balance", JSONObject()
            .put("accountId", accountId).put("storeId", storeId).put("amountMga", amountMga)
            .put("reason", reason.trim()).put("idempotencyKey", idempotencyKey).put("expectedVersion", expectedVersion))
        require(response.optString("status") == "SET" && response.optLong("amountMga", -1) == amountMga) {
            "FINANCIAL_ACCOUNT_OPENING_RESPONSE_INVALID"
        }
    }

    suspend fun correctFinancialAccountOpening(
        accountId: String, storeId: String, deltaMga: Long, reason: String, idempotencyKey: String, expectedVersion: Int,
    ) {
        require(accountId.isCanonicalUuid() && storeId.matches(Regex("A[1-5]"))) { "FINANCIAL_ACCOUNT_ID_INVALID" }
        require(deltaMga != 0L && kotlin.math.abs(deltaMga) <= 9_007_199_254_740_991L) {
            "FINANCIAL_ACCOUNT_OPENING_CORRECTION_AMOUNT_INVALID"
        }
        require(reason.isNotBlank() && reason.length <= 500 && idempotencyKey.isCanonicalUuid()) {
            "FINANCIAL_ACCOUNT_OPENING_CORRECTION_INPUT_INVALID"
        }
        val response = post("/v1/finance/accounts/opening-correction", JSONObject()
            .put("accountId", accountId).put("storeId", storeId).put("deltaMga", deltaMga)
            .put("reason", reason.trim()).put("idempotencyKey", idempotencyKey).put("expectedVersion", expectedVersion))
        require(response.optString("status") == "APPLIED" && response.optLong("deltaMga", 0) == deltaMga) {
            "FINANCIAL_ACCOUNT_OPENING_CORRECTION_RESPONSE_INVALID"
        }
    }

    suspend fun createSupplier(displayName: String, phone: String, address: String, notes: String, idempotencyKey: String): String {
        require(displayName.trim().isNotEmpty() && displayName.trim().length <= 160) { "SUPPLIER_NAME_INVALID" }
        require(idempotencyKey.isCanonicalUuid()) { "IDEMPOTENCY_KEY_INVALID" }
        val response = post("/v1/suppliers", JSONObject()
            .put("displayName", displayName.trim()).put("phone", phone.trim())
            .put("address", address.trim()).put("notes", notes.trim())
            .put("idempotencyKey", idempotencyKey))
        require(response.optString("status") == "CREATED" && response.optString("supplierId").isNotBlank()) {
            "SUPPLIER_CREATE_RESPONSE_INVALID"
        }
        return response.getString("supplierId")
    }

    suspend fun recordExpense(
        storeId: String, accountId: String, category: String, amountMga: Long,
        paymentMethod: String, description: String, idempotencyKey: String,
    ): String {
        require(storeId.matches(Regex("A[1-5]"))) { "STORE_ID_INVALID" }
        require(accountId.isCanonicalUuid()) { "FINANCIAL_ACCOUNT_ID_INVALID" }
        require(category in setOf("LOYER","ELECTRICITE","EAU","INTERNET_TELEPHONE","TRANSPORT","CARBURANT",
            "SALAIRE","ENTRETIEN_REPARATION","FOURNITURES","FRAIS_BANCAIRES","AUTRES")) { "EXPENSE_CATEGORY_INVALID" }
        require(amountMga in 1..9_007_199_254_740_991L) { "EXPENSE_AMOUNT_INVALID" }
        require(paymentMethod in setOf("CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","BANK","OTHER")) {
            "PAYMENT_METHOD_INVALID"
        }
        require(description.length <= 500) { "EXPENSE_DESCRIPTION_INVALID" }
        require(idempotencyKey.isCanonicalUuid()) { "IDEMPOTENCY_KEY_INVALID" }
        val response = post("/v1/finance/expenses", JSONObject()
            .put("storeId",storeId).put("accountId",accountId).put("category",category)
            .put("amountMga",amountMga).put("paymentMethod",paymentMethod)
            .put("description",description.trim()).put("idempotencyKey",idempotencyKey))
        require(response.optString("status") == "APPLIED" && response.optString("expenseId").isNotBlank()) {
            "EXPENSE_CREATE_RESPONSE_INVALID"
        }
        return response.getString("expenseId")
    }


    suspend fun loadActiveLocalProducts(): List<ProductEntity> {
        val dao = productDao ?: error("LOCAL_PRODUCT_CATALOG_UNAVAILABLE")
        return dao.getAllProducts().first().filter { it.isActive }
    }

    suspend fun createPurchase(
        storeId: String,
        supplierId: String,
        lines: List<LocalPurchaseLineInput>,
        idempotencyKey: String,
    ): String {
        require(storeId.matches(Regex("A[1-5]"))) { "STORE_ID_INVALID" }
        require(supplierId.isCanonicalUuid()) { "SUPPLIER_ID_INVALID" }
        require(lines.isNotEmpty() && lines.size <= 100) { "PURCHASE_LINES_INVALID" }
        require(idempotencyKey.isCanonicalUuid()) { "IDEMPOTENCY_KEY_INVALID" }
        val mappings = identityMappings ?: error("REMOTE_PRODUCT_IDENTITY_MAPPING_REQUIRED")
        val seen = mutableSetOf<Long>()
        val jsonLines = JSONArray()
        lines.forEach { line ->
            require(line.localProductId > 0 && seen.add(line.localProductId)) { "PURCHASE_PRODUCT_DUPLICATE_OR_INVALID" }
            require(line.quantity in 1..Int.MAX_VALUE) { "PURCHASE_QUANTITY_INVALID" }
            require(line.unitCostMga in 0..9_007_199_254_740_991L) { "PURCHASE_UNIT_COST_INVALID" }
            val serverProductId = mappings.requireServerId("PRODUCT", line.localProductId)
            require(serverProductId.isCanonicalUuid()) { "REMOTE_PRODUCT_UUID_INVALID" }
            jsonLines.put(JSONObject()
                .put("productId", serverProductId)
                .put("quantity", line.quantity)
                .put("unitCostMga", line.unitCostMga))
        }
        val response = post("/v1/purchases", JSONObject()
            .put("storeId", storeId)
            .put("supplierId", supplierId)
            .put("idempotencyKey", idempotencyKey)
            .put("lines", jsonLines))
        require(response.optString("status") == "RECEIVED" && response.optString("purchaseId").isNotBlank()) {
            "PURCHASE_CREATE_RESPONSE_INVALID"
        }
        return response.getString("purchaseId")
    }

    suspend fun recordSupplierPayment(
        storeId: String,
        purchaseId: String,
        accountId: String,
        amountMga: Long,
        paymentMethod: String,
        note: String,
        idempotencyKey: String,
    ): String {
        require(storeId.matches(Regex("A[1-5]"))) { "STORE_ID_INVALID" }
        require(purchaseId.isNotBlank() && purchaseId.length <= 100) { "PURCHASE_ID_INVALID" }
        require(accountId.isCanonicalUuid()) { "FINANCIAL_ACCOUNT_ID_INVALID" }
        require(amountMga in 1..9_007_199_254_740_991L) { "SUPPLIER_PAYMENT_AMOUNT_INVALID" }
        require(paymentMethod in setOf("CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","BANK","OTHER")) {
            "PAYMENT_METHOD_INVALID"
        }
        require(note.length <= 500) { "SUPPLIER_PAYMENT_NOTE_INVALID" }
        require(idempotencyKey.isCanonicalUuid()) { "IDEMPOTENCY_KEY_INVALID" }
        val response = post("/v1/finance/supplier-payments", JSONObject()
            .put("storeId", storeId).put("purchaseId", purchaseId)
            .put("accountId", accountId).put("amountMga", amountMga)
            .put("paymentMethod", paymentMethod).put("note", note.trim())
            .put("idempotencyKey", idempotencyKey))
        require(response.optString("status") == "APPLIED" && response.optString("paymentId").isNotBlank()) {
            "SUPPLIER_PAYMENT_RESPONSE_INVALID"
        }
        return response.getString("paymentId")
    }


    suspend fun openDailyClosings(storeId: String): DailyClosingSnapshot {
        require(storeId.matches(Regex("A[1-5]"))) { "STORE_ID_INVALID" }
        val root = post("/v1/finance/daily-closings/open", JSONObject().put("storeId", storeId))
        require(root.optInt("protocolVersion", -1) == 1) { "FINANCIAL_DAILY_PROTOCOL_INVALID" }
        val rows = root.optJSONArray("sessions") ?: error("FINANCIAL_DAILY_SESSIONS_MISSING")
        val sessions = (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            require(row.getString("store_id") == storeId) { "FINANCIAL_DAILY_STORE_MISMATCH" }
            DailyClosingRow(
                sessionId = row.getString("session_id"),
                storeId = row.getString("store_id"),
                accountId = row.getString("account_id"),
                businessDate = row.getString("business_date"),
                status = row.getString("status"),
                openingBalanceMga = safeMga(row, "opening_balance_mga", allowNegative = true),
                openingStatus = row.optString("opening_status", "PENDING_GERANT_CONFIRMATION"),
                openingCountedBalanceMga = if (row.isNull("opening_counted_balance_mga")) null else safeMga(row, "opening_counted_balance_mga"),
                openingDifferenceMga = if (row.isNull("opening_difference_mga")) null else safeMga(row, "opening_difference_mga", allowNegative = true),
                expectedBalanceMga = safeMga(row, "expected_balance_mga", allowNegative = true),
                countedBalanceMga = if (row.isNull("counted_balance_mga")) null else safeMga(row, "counted_balance_mga", allowNegative = true),
                differenceMga = if (row.isNull("difference_mga")) null else safeMga(row, "difference_mga", allowNegative = true),
                noMovementConfirmed = row.optInt("no_movement_confirmed", 0) == 1,
                closingReason = row.optString("closing_reason"),
                correctionReason = row.optString("correction_reason"),
                version = row.getInt("version"),
                accountName = row.getString("account_name"),
                accountType = row.getString("account_type"),
            )
        }
        val requestsJson = root.optJSONArray("reopenRequests") ?: JSONArray()
        val requests = (0 until requestsJson.length()).map { index ->
            val row = requestsJson.getJSONObject(index)
            require(row.getString("store_id") == storeId) { "FINANCIAL_DAILY_REOPEN_STORE_MISMATCH" }
            DailyReopenRequestRow(
                requestId = row.getString("request_id"),
                originalSessionId = row.getString("original_session_id"),
                requestedBy = row.getString("requested_by"),
                reason = row.getString("reason"),
                createdAt = row.getLong("created_at"),
                storeId = row.getString("store_id"),
                accountId = row.getString("account_id"),
                businessDate = row.getString("business_date"),
            )
        }
        val blockedJson = root.optJSONArray("blockedAccounts") ?: JSONArray()
        val blocked = (0 until blockedJson.length()).map { blockedJson.getJSONObject(it).getString("accountId") }
        return DailyClosingSnapshot(root.getString("businessDate"), sessions, requests, blocked)
    }


    suspend fun confirmDailyOpening(sessionId: String, countedOpeningBalanceMga: Long, expectedVersion: Int) {
        require(sessionId.isCanonicalUuid()) { "FINANCIAL_DAILY_SESSION_ID_INVALID" }
        require(countedOpeningBalanceMga in 0..9_007_199_254_740_991L) { "FINANCIAL_DAILY_OPENING_COUNT_INVALID" }
        require(expectedVersion >= 1) { "FINANCIAL_DAILY_VERSION_INVALID" }
        val response = post("/v1/finance/daily-closings/opening-confirm", JSONObject()
            .put("sessionId", sessionId)
            .put("countedOpeningBalanceMga", countedOpeningBalanceMga)
            .put("expectedVersion", expectedVersion))
        require(response.optString("status") in setOf("CONFIRMED", "PENDING_ADMIN_VALIDATION")) {
            "FINANCIAL_DAILY_OPENING_RESPONSE_INVALID"
        }
    }

    suspend fun decideDailyOpening(sessionId: String, decision: String, reason: String, expectedVersion: Int) {
        require(sessionId.isCanonicalUuid()) { "FINANCIAL_DAILY_SESSION_ID_INVALID" }
        require(decision in setOf("APPROVE", "REJECT")) { "FINANCIAL_DAILY_OPENING_DECISION_INVALID" }
        require(reason.length <= 500 && (decision != "REJECT" || reason.isNotBlank())) {
            "FINANCIAL_DAILY_OPENING_REASON_INVALID"
        }
        val body = JSONObject().put("sessionId", sessionId).put("decision", decision).put("expectedVersion", expectedVersion)
        if (reason.isNotBlank()) body.put("reason", reason.trim())
        val response = post("/v1/finance/daily-closings/opening-decision", body)
        require(response.optString("status") == if (decision == "APPROVE") "PENDING_CASH_ADJUSTMENT" else "REJECTED") {
            "FINANCIAL_DAILY_OPENING_DECISION_RESPONSE_INVALID"
        }
    }

    suspend fun recordDailyOpeningAdjustment(sessionId: String, idempotencyKey: String, reason: String, expectedVersion: Int) {
        require(sessionId.isCanonicalUuid() && idempotencyKey.isCanonicalUuid()) {
            "FINANCIAL_OPENING_ADJUSTMENT_ID_INVALID"
        }
        require(reason.isNotBlank() && reason.length <= 500) { "FINANCIAL_OPENING_ADJUSTMENT_REASON_INVALID" }
        require(expectedVersion >= 2) { "FINANCIAL_OPENING_ADJUSTMENT_VERSION_INVALID" }
        val response = post("/v1/finance/daily-closings/opening-adjustment", JSONObject()
            .put("sessionId", sessionId).put("idempotencyKey", idempotencyKey)
            .put("reason", reason.trim()).put("expectedVersion", expectedVersion))
        require(response.optString("status") == "APPLIED" &&
            response.optString("direction") in setOf("INFLOW", "OUTFLOW") &&
            response.optLong("amountMga", 0) > 0) {
            "FINANCIAL_OPENING_ADJUSTMENT_RESPONSE_INVALID"
        }
    }

    suspend fun submitDailyClosing(
        sessionId: String,
        countedBalanceMga: Long,
        noMovementConfirmed: Boolean,
        expectedVersion: Int,
    ) {
        require(sessionId.isCanonicalUuid()) { "FINANCIAL_DAILY_SESSION_ID_INVALID" }
        require(countedBalanceMga in 0..9_007_199_254_740_991L) { "FINANCIAL_DAILY_COUNT_INVALID" }
        require(expectedVersion >= 1) { "FINANCIAL_DAILY_VERSION_INVALID" }
        val response = post("/v1/finance/daily-closings/submit", JSONObject()
            .put("sessionId", sessionId)
            .put("countedBalanceMga", countedBalanceMga)
            .put("noMovementConfirmed", noMovementConfirmed)
            .put("closingReason", if (noMovementConfirmed) "AUCUN_MOUVEMENT" else "")
            .put("expectedVersion", expectedVersion))
        require(response.optString("status") == "CLOSING_SUBMITTED") { "FINANCIAL_DAILY_SUBMIT_RESPONSE_INVALID" }
    }

    suspend fun decideDailyClosing(sessionId: String, decision: String, reason: String, expectedVersion: Int) {
        require(sessionId.isCanonicalUuid()) { "FINANCIAL_DAILY_SESSION_ID_INVALID" }
        require(decision in setOf("APPROVE", "REJECT")) { "FINANCIAL_DAILY_DECISION_INVALID" }
        require(reason.length <= 500 && (decision != "REJECT" || reason.isNotBlank())) { "FINANCIAL_DAILY_REASON_INVALID" }
        val body = JSONObject().put("sessionId", sessionId).put("decision", decision).put("expectedVersion", expectedVersion)
        if (reason.isNotBlank()) body.put("reason", reason.trim())
        val response = post("/v1/finance/daily-closings/decision", body)
        require(response.optString("status") == if (decision == "APPROVE") "APPROVED" else "REJECTED") {
            "FINANCIAL_DAILY_DECISION_RESPONSE_INVALID"
        }
    }

    suspend fun requestDailyReopen(sessionId: String, reason: String, requestId: String) {
        require(sessionId.isCanonicalUuid() && requestId.isCanonicalUuid()) { "FINANCIAL_DAILY_REOPEN_ID_INVALID" }
        require(reason.isNotBlank() && reason.length <= 500) { "FINANCIAL_DAILY_REOPEN_REASON_INVALID" }
        val response = post("/v1/finance/daily-closings/reopen-request", JSONObject()
            .put("requestId", requestId).put("sessionId", sessionId).put("reason", reason.trim()))
        require(response.optString("status") in setOf("PENDING", "APPROVED", "REJECTED")) {
            "FINANCIAL_DAILY_REOPEN_REQUEST_RESPONSE_INVALID"
        }
    }


    suspend fun recordDailyCashAdjustment(
        sessionId: String,
        idempotencyKey: String,
        reason: String,
        expectedVersion: Int,
    ) {
        require(sessionId.isCanonicalUuid() && idempotencyKey.isCanonicalUuid()) {
            "FINANCIAL_CASH_ADJUSTMENT_ID_INVALID"
        }
        require(reason.isNotBlank() && reason.length <= 500) { "FINANCIAL_CASH_ADJUSTMENT_REASON_INVALID" }
        require(expectedVersion >= 2) { "FINANCIAL_CASH_ADJUSTMENT_VERSION_INVALID" }
        val response = post("/v1/finance/daily-closings/adjustment", JSONObject()
            .put("sessionId", sessionId)
            .put("idempotencyKey", idempotencyKey)
            .put("reason", reason.trim())
            .put("expectedVersion", expectedVersion))
        require(response.optString("status") == "APPLIED" &&
            response.optString("direction") in setOf("INFLOW", "OUTFLOW") &&
            response.optLong("amountMga", 0) > 0) {
            "FINANCIAL_CASH_ADJUSTMENT_RESPONSE_INVALID"
        }
    }

    suspend fun decideDailyReopen(requestId: String, decision: String, reason: String = "") {
        require(requestId.isCanonicalUuid()) { "FINANCIAL_DAILY_REOPEN_ID_INVALID" }
        require(decision in setOf("APPROVE", "REJECT")) { "FINANCIAL_DAILY_REOPEN_DECISION_INVALID" }
        require(reason.length <= 500 && (decision != "REJECT" || reason.isNotBlank())) {
            "FINANCIAL_DAILY_REOPEN_REASON_INVALID"
        }
        val body = JSONObject().put("requestId", requestId).put("decision", decision)
        if (reason.isNotBlank()) body.put("reason", reason.trim())
        val response = post("/v1/finance/daily-closings/reopen-decision", body)
        require(response.optString("status") == if (decision == "APPROVE") "APPROVED" else "REJECTED") {
            "FINANCIAL_DAILY_REOPEN_DECISION_RESPONSE_INVALID"
        }
    }

    private fun String.isCanonicalUuid(): Boolean = runCatching {
        java.util.UUID.fromString(this).toString().equals(this, ignoreCase = true) && length == 36
    }.getOrDefault(false)

    private suspend fun post(path: String, body: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        val session = sessions.read() ?: error("WORKER_SESSION_REQUIRED")
        require(session.expiresAt > System.currentTimeMillis() / 1000L) { "WORKER_SESSION_EXPIRED" }
        val origin = baseUrl.trim().trimEnd('/')
        val uri = URI(origin)
        require(uri.scheme == "https" && !uri.host.isNullOrBlank() &&
            uri.rawQuery == null && uri.rawFragment == null &&
            uri.rawPath.orEmpty().let { it.isEmpty() || it == "/" }) {
            "WORKER_BASE_URL_INVALID"
        }
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        val proof = signer.sign("POST", path, bytes)
        val request = Request.Builder()
            .url(origin + path)
            .post(bytes.toRequestBody(mediaType))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer ${session.accessToken}")
            .header("X-Faneva-Device-Id", proof.deviceId)
            .header("X-Faneva-Timestamp", proof.timestamp)
            .header("X-Faneva-Nonce", proof.nonce)
            .header("X-Faneva-Signature", proof.signature)
            .build()
        client.newCall(request).execute().use { response ->
            val responseText = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                throw IllegalStateException("WORKER_FINANCE_HTTP_${response.code}:${responseText.take(120)}")
            }
            require(responseText.isNotBlank()) { "WORKER_FINANCE_RESPONSE_EMPTY" }
            JSONObject(responseText)
        }
    }

    private fun parseAccounts(root: JSONObject, storeId: String): List<FinancialAccountRow> {
        require(root.optInt("protocolVersion", -1) == 1) { "FINANCIAL_ACCOUNT_PROTOCOL_INVALID" }
        val rows = root.optJSONArray("accounts") ?: error("FINANCIAL_ACCOUNT_ROWS_MISSING")
        return (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            val rowStore = row.getString("store_id")
            require(rowStore == storeId) { "FINANCIAL_ACCOUNT_STORE_MISMATCH" }
            FinancialAccountRow(
                accountId = row.getString("account_id"),
                storeId = rowStore,
                accountType = row.getString("account_type"),
                accountName = row.getString("account_name"),
                status = row.getString("status"),
                balanceMga = safeMga(row, "balance_mga", allowNegative = true),
                openingBalanceStatus = row.optString("opening_balance_status", "PENDING_ADMIN"),
                openingBalanceMga = safeMga(row, "opening_balance_mga"),
                openingBalanceReason = row.optString("opening_balance_reason", ""),
                version = row.optInt("version", 1),
            )
        }
    }

    private fun parseSuppliers(root: JSONObject, allowedStoreIds: Set<String>): List<SupplierBalanceRow> {
        require(root.optInt("protocolVersion", -1) == 1) { "SUPPLIER_PROTOCOL_INVALID" }
        val stores = root.optJSONArray("storeIds") ?: error("SUPPLIER_STORE_SCOPE_MISSING")
        val returnedStores = (0 until stores.length()).map { stores.getString(it) }.toSet()
        require(returnedStores == allowedStoreIds) { "SUPPLIER_STORE_SCOPE_MISMATCH" }
        val rows = root.optJSONArray("suppliers") ?: error("SUPPLIER_ROWS_MISSING")
        return (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            SupplierBalanceRow(
                supplierId = row.getString("supplier_id"),
                displayName = row.getString("display_name"),
                phone = row.optString("phone"),
                status = row.getString("status"),
                purchasedMga = safeMga(row, "purchased_mga"),
                paidMga = safeMga(row, "paid_mga"),
                outstandingMga = safeMga(row, "outstanding_mga"),
            )
        }
    }

    private fun parsePurchases(root: JSONObject, storeId: String): List<PurchaseRow> {
        require(root.optInt("protocolVersion", -1) == 1 && root.optString("storeId") == storeId) {
            "PURCHASE_STORE_SCOPE_MISMATCH"
        }
        val rows = root.optJSONArray("purchases") ?: error("PURCHASE_ROWS_MISSING")
        return (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            require(row.getString("store_id") == storeId) { "PURCHASE_ROW_STORE_MISMATCH" }
            val linesJson = row.optJSONArray("lines") ?: JSONArray()
            val lines = (0 until linesJson.length()).map { lineIndex ->
                val line = linesJson.getJSONObject(lineIndex)
                PurchaseLineRow(
                    productName = line.getString("product_name_snapshot"),
                    quantity = line.getInt("quantity"),
                    lineTotalMga = safeMga(line, "line_total_mga"),
                )
            }
            PurchaseRow(
                purchaseId = row.getString("purchase_id"),
                purchaseNumber = row.getString("purchase_number"),
                storeId = storeId,
                supplierName = row.getString("supplier_name"),
                totalMga = safeMga(row, "total_mga"),
                paidMga = safeMga(row, "paid_mga"),
                outstandingMga = safeMga(row, "outstanding_mga"),
                lines = lines,
            )
        }
    }

    private fun safeMga(row: JSONObject, key: String, allowNegative: Boolean = false): Long {
        val value = row.opt(key)
        require(value is Number) { "FINANCE_AMOUNT_INVALID" }
        val number = value.toDouble()
        require(number.isFinite() && number >= (if (allowNegative) -9007199254740991.0 else 0.0) && number % 1.0 == 0.0 &&
            number <= 9007199254740991.0) { "FINANCE_AMOUNT_INVALID" }
        return number.toLong()
    }
}
