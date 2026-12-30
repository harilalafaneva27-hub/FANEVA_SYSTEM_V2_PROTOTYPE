package com.example.data.repository

import android.content.Context
import com.example.data.security.DeviceRequestSigner
import com.example.data.security.WorkerSessionStore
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
