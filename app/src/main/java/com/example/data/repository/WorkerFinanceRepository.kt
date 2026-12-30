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
import java.util.concurrent.TimeUnit

data class FinancialAccountRow(
    val accountId: String,
    val storeId: String,
    val accountType: String,
    val accountName: String,
    val status: String,
    val balanceMga: Long,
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
