package com.example.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.example.data.export.FinanceReportExporter
import com.example.data.repository.FinanceReadSnapshot
import com.example.data.repository.FinanceDashboardReport
import com.example.data.repository.DailyClosingSnapshot
import com.example.data.repository.LocalPurchaseLineInput
import com.example.data.repository.WorkerFinanceRepository
import com.example.data.local.entity.ProductEntity
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale
import java.util.UUID

private data class PurchaseDraftLine(
    val localProductId: Long = 0,
    val quantityText: String = "1",
    val unitCostText: String = "",
)

@Composable
fun CashFlowReadScreen(
    repository: WorkerFinanceRepository,
    storeId: String,
    allowedStoreIds: Set<String>,
    modifier: Modifier = Modifier,
    currentRole: String = "GERANT",
) {
    var snapshot by remember { mutableStateOf<FinanceReadSnapshot?>(null) }
    var dashboardReport by remember { mutableStateOf<FinanceDashboardReport?>(null) }
    var reportFromDate by remember { mutableStateOf("") }
    var reportToDate by remember { mutableStateOf("") }
    var reportLoading by remember { mutableStateOf(false) }
    var dailySnapshot by remember { mutableStateOf<DailyClosingSnapshot?>(null) }
    var dailyActionMessage by remember { mutableStateOf<String?>(null) }
    var dailySaving by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var supplierName by remember { mutableStateOf("") }
    var supplierPhone by remember { mutableStateOf("") }
    var supplierAddress by remember { mutableStateOf("") }
    var supplierNotes by remember { mutableStateOf("") }
    var supplierRequestKey by remember { mutableStateOf<String?>(null) }
    var supplierSaving by remember { mutableStateOf(false) }
    var supplierMessage by remember { mutableStateOf<String?>(null) }
    var expenseAmount by remember { mutableStateOf("") }
    var expenseDescription by remember { mutableStateOf("") }
    var expenseCategory by remember { mutableStateOf("AUTRES") }
    var expenseMethod by remember { mutableStateOf("CASH") }
    var expenseAccountId by remember { mutableStateOf<String?>(null) }
    var expenseCategoryMenu by remember { mutableStateOf(false) }
    var expenseMethodMenu by remember { mutableStateOf(false) }
    var expenseAccountMenu by remember { mutableStateOf(false) }
    var expenseRequestKey by remember { mutableStateOf<String?>(null) }
    var expenseSaving by remember { mutableStateOf(false) }
    var expenseMessage by remember { mutableStateOf<String?>(null) }
    var localProducts by remember { mutableStateOf<List<ProductEntity>>(emptyList()) }
    var purchaseSupplierId by remember { mutableStateOf<String?>(null) }
    var purchaseSupplierMenu by remember { mutableStateOf(false) }
    var purchaseProducts by remember { mutableStateOf<List<ProductEntity>>(emptyList()) }
    val purchaseLines = remember { mutableStateListOf(PurchaseDraftLine()) }
    var purchaseLineMenus by remember { mutableStateOf(setOf<Int>()) }
    var purchaseSaving by remember { mutableStateOf(false) }
    var purchaseRequestKey by remember { mutableStateOf<String?>(null) }
    var purchaseMessage by remember { mutableStateOf<String?>(null) }
    var paymentPurchaseId by remember { mutableStateOf<String?>(null) }
    var paymentPurchaseMenu by remember { mutableStateOf(false) }
    var paymentAccountId by remember { mutableStateOf<String?>(null) }
    var paymentAccountMenu by remember { mutableStateOf(false) }
    var paymentAmount by remember { mutableStateOf("") }
    var paymentMethod by remember { mutableStateOf("CASH") }
    var paymentMethodMenu by remember { mutableStateOf(false) }
    var paymentNote by remember { mutableStateOf("") }
    var paymentRequestKey by remember { mutableStateOf<String?>(null) }
    var paymentSaving by remember { mutableStateOf(false) }
    var paymentMessage by remember { mutableStateOf<String?>(null) }
    var newAccountName by remember { mutableStateOf("") }
    var newAccountId by remember { mutableStateOf(UUID.randomUUID().toString()) }
    var newAccountType by remember { mutableStateOf("CASH") }
    var newAccountTypeMenu by remember { mutableStateOf(false) }
    var accountSaving by remember { mutableStateOf(false) }
    var accountMessage by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var exportMessage by remember { mutableStateOf<String?>(null) }
    val exportReport = dashboardReport
    val pdfLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/pdf")) { uri ->
        if (uri != null && exportReport != null) {
            runCatching {
                context.contentResolver.openOutputStream(uri)?.use {
                    it.write(FinanceReportExporter.toPdf(exportReport, storeId))
                } ?: error("EXPORT_DESTINATION_UNAVAILABLE")
            }.onSuccess { exportMessage = "Rapport PDF enregistré." }
                .onFailure { exportMessage = "Échec export PDF : ${it.message}" }
        }
    }
    val xlsxLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )) { uri ->
        if (uri != null && exportReport != null) {
            runCatching {
                context.contentResolver.openOutputStream(uri)?.use {
                    it.write(FinanceReportExporter.toXlsx(exportReport, storeId))
                } ?: error("EXPORT_DESTINATION_UNAVAILABLE")
            }.onSuccess { exportMessage = "Rapport Excel enregistré." }
                .onFailure { exportMessage = "Échec export Excel : ${it.message}" }
        }
    }

    fun refresh() {
        if (storeId !in allowedStoreIds || allowedStoreIds.isEmpty()) {
            error = "Magasin non autorisé par la session serveur."
            snapshot = null
            return
        }
        scope.launch {
            loading = true
            error = null
            try {
                snapshot = repository.readSnapshot(storeId, allowedStoreIds)
                dashboardReport = repository.readDashboardReport(setOf(storeId))
                dailySnapshot = repository.openDailyClosings(storeId)
                localProducts = repository.loadActiveLocalProducts()
            } catch (failure: Exception) {
                snapshot = null
                dashboardReport = null
                error = failure.message ?: "Lecture Cash Flow impossible."
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(storeId, allowedStoreIds) { refresh() }
    val money = remember { NumberFormat.getIntegerInstance(Locale("fr", "FR")) }

    LazyColumn(
        modifier = modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Column {
                    Text("Cash Flow", style = MaterialTheme.typography.headlineSmall)
                    Text("Données serveur · Magasin $storeId", style = MaterialTheme.typography.bodyMedium)
                }
                OutlinedButton(onClick = ::refresh, enabled = !loading) { Text("Actualiser") }
            }
        }
        if (loading) item { CircularProgressIndicator() }
        dashboardReport?.let { report ->
            item {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                        Text("Tableau de bord financier", style = MaterialTheme.typography.titleLarge)
                        Text("Période : ${report.fromDate} au ${report.toDate}", style = MaterialTheme.typography.bodySmall)
                        Text("Période personnalisée (AAAA-MM-JJ)", style = MaterialTheme.typography.labelMedium)
                        OutlinedTextField(
                            value = reportFromDate, onValueChange = { reportFromDate = it },
                            label = { Text("Date début") }, singleLine = true, modifier = Modifier.fillMaxWidth()
                        )
                        OutlinedTextField(
                            value = reportToDate, onValueChange = { reportToDate = it },
                            label = { Text("Date fin") }, singleLine = true, modifier = Modifier.fillMaxWidth()
                        )
                        OutlinedButton(
                            enabled = !reportLoading && ((reportFromDate.isBlank() && reportToDate.isBlank()) ||
                                (reportFromDate.isNotBlank() && reportToDate.isNotBlank())),
                            onClick = {
                                scope.launch {
                                    reportLoading = true
                                    exportMessage = null
                                    try {
                                        dashboardReport = repository.readDashboardReport(
                                            setOf(storeId),
                                            reportFromDate.trim().takeIf { it.isNotEmpty() },
                                            reportToDate.trim().takeIf { it.isNotEmpty() }
                                        )
                                    } catch (failure: Exception) {
                                        exportMessage = "Lecture rapport impossible : ${failure.message}"
                                    } finally { reportLoading = false }
                                }
                            }
                        ) { Text(if (reportLoading) "Chargement…" else "Charger la période") }
                        Text("Encaissements réels : ${money.format(report.receiptsMga)} MGA")
                        Text("Dépenses et paiements fournisseurs : ${money.format(report.operatingOutflowsMga)} MGA")
                        Text("Solde net des mouvements d'exploitation : ${money.format(report.receiptsMga - report.operatingOutflowsMga)} MGA")
                        Text("Créances clients : ${money.format(report.customerReceivablesMga)} MGA")
                        Text("Dettes fournisseurs : ${money.format(report.supplierOutstandingMga)} MGA")
                        Text("Clôtures non approuvées : ${report.pendingDailyClosings}")
                        if (report.accountBalances.isNotEmpty()) {
                            Text("Soldes des comptes financiers", style = MaterialTheme.typography.titleMedium)
                            report.accountBalances.forEach { row ->
                                Text("${row.storeId} · ${row.accountType} · ${row.accountName} : ${money.format(row.balanceMga)} MGA · ${row.status}",
                                    style = MaterialTheme.typography.bodySmall)
                            }
                        }
                        if (report.adjustmentsInMga != 0L || report.adjustmentsOutMga != 0L) {
                            Text("Ajustements caisse · Entrée : ${money.format(report.adjustmentsInMga)} MGA · Sortie : ${money.format(report.adjustmentsOutMga)} MGA")
                        }
                        if (report.transferInMga != 0L || report.transferOutMga != 0L) {
                            Text("Transferts internes · Entrée : ${money.format(report.transferInMga)} MGA · Sortie : ${money.format(report.transferOutMga)} MGA")
                        }
                        if (report.expenseBreakdown.isNotEmpty()) {
                            Text("Dépenses par catégorie", style = MaterialTheme.typography.titleMedium)
                            report.expenseBreakdown.forEach { row ->
                                Text("${row.category} : ${money.format(row.amountMga)} MGA (${row.operationCount})",
                                    style = MaterialTheme.typography.bodySmall)
                            }
                        }
                        if (report.paymentMethodBreakdown.isNotEmpty()) {
                            Text("Détail des modes de paiement", style = MaterialTheme.typography.titleMedium)
                            report.paymentMethodBreakdown.forEach { row ->
                                Text("${row.transactionType} · ${row.direction} · ${row.paymentMethod} / ${row.paymentCategory} : ${money.format(row.amountMga)} MGA (${row.operationCount})",
                                    style = MaterialTheme.typography.bodySmall)
                            }
                        }
                        Text("Les ventes à crédit non encaissées et les transferts internes ne sont pas comptés comme recettes.",
                            style = MaterialTheme.typography.bodySmall)
                        if (currentRole != "VENDEUR") {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(onClick = { pdfLauncher.launch("CashFlow-$storeId-${report.fromDate}-${report.toDate}.pdf") }) {
                                    Text("Exporter PDF")
                                }
                                OutlinedButton(onClick = { xlsxLauncher.launch("CashFlow-$storeId-${report.fromDate}-${report.toDate}.xlsx") }) {
                                    Text("Exporter Excel")
                                }
                            }
                            exportMessage?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
            }
        }
        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Créer un fournisseur", style = MaterialTheme.typography.titleLarge)
                    OutlinedTextField(supplierName, { supplierName = it }, label = { Text("Nom du fournisseur") },
                        modifier = Modifier.fillMaxWidth(), singleLine = true)
                    OutlinedTextField(supplierPhone, { supplierPhone = it }, label = { Text("Téléphone (facultatif)") },
                        modifier = Modifier.fillMaxWidth(), singleLine = true)
                    OutlinedTextField(supplierAddress, { supplierAddress = it }, label = { Text("Adresse (facultatif)") },
                        modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(supplierNotes, { supplierNotes = it }, label = { Text("Notes (facultatif)") },
                        modifier = Modifier.fillMaxWidth())
                    supplierMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                    Button(enabled = !supplierSaving && supplierName.trim().isNotEmpty() &&
                        supplierName.trim().length <= 160, onClick = {
                        val requestKey = supplierRequestKey ?: UUID.randomUUID().toString()
                        supplierRequestKey = requestKey
                        scope.launch {
                            supplierSaving = true
                            supplierMessage = null
                            try {
                                repository.createSupplier(supplierName, supplierPhone, supplierAddress, supplierNotes, requestKey)
                                supplierRequestKey = null
                                supplierName = ""; supplierPhone = ""; supplierAddress = ""; supplierNotes = ""
                                supplierMessage = "Fournisseur créé sur le serveur."
                                refresh()
                            } catch (failure: Exception) {
                                supplierMessage = failure.message ?: "Échec. Réessayez avec la même clé."
                            } finally { supplierSaving = false }
                        }
                    }) { Text(if (supplierSaving) "Enregistrement…" else "Créer le fournisseur") }
                    Text("En cas d’erreur réseau, la clé d’idempotence est conservée pour sécuriser la reprise.",
                        style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        error?.let { message ->
            item { Text(message, color = MaterialTheme.colorScheme.error) }
        }

        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Enregistrer une dépense", style = MaterialTheme.typography.titleLarge)
                    val activeAccounts = snapshot?.accounts?.filter { it.status == "ACTIVE" && it.openingBalanceStatus == "SET" }.orEmpty()
                    TextButton(onClick = { expenseAccountMenu = true }, enabled = activeAccounts.isNotEmpty()) {
                        Text(activeAccounts.firstOrNull { it.accountId == expenseAccountId }?.let {
                            "Compte : ${it.accountName} (${it.accountType})"
                        } ?: "Choisir un compte financier")
                    }
                    DropdownMenu(expanded = expenseAccountMenu, onDismissRequest = { expenseAccountMenu = false }) {
                        activeAccounts.forEach { account ->
                            DropdownMenuItem(text = { Text("${account.accountName} · ${account.accountType}") },
                                onClick = { expenseAccountId = account.accountId; expenseAccountMenu = false })
                        }
                    }
                    OutlinedTextField(expenseAmount, { expenseAmount = it.filter(Char::isDigit) },
                        label = { Text("Montant (MGA)") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                    TextButton(onClick = { expenseCategoryMenu = true }) { Text("Catégorie : $expenseCategory") }
                    DropdownMenu(expanded = expenseCategoryMenu, onDismissRequest = { expenseCategoryMenu = false }) {
                        listOf("LOYER","ELECTRICITE","EAU","INTERNET_TELEPHONE","TRANSPORT","CARBURANT",
                            "SALAIRE","ENTRETIEN_REPARATION","FOURNITURES","FRAIS_BANCAIRES","AUTRES").forEach { value ->
                            DropdownMenuItem(text = { Text(value) }, onClick = { expenseCategory = value; expenseCategoryMenu = false })
                        }
                    }
                    TextButton(onClick = { expenseMethodMenu = true }) { Text("Mode : $expenseMethod") }
                    DropdownMenu(expanded = expenseMethodMenu, onDismissRequest = { expenseMethodMenu = false }) {
                        listOf("CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","OTHER").forEach { value ->
                            DropdownMenuItem(text = { Text(value) }, onClick = { expenseMethod = value; expenseMethodMenu = false })
                        }
                    }
                    OutlinedTextField(expenseDescription, { expenseDescription = it },
                        label = { Text("Motif / description") }, modifier = Modifier.fillMaxWidth())
                    expenseMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                    val parsedAmount = expenseAmount.toLongOrNull()
                    Button(enabled = !expenseSaving && expenseAccountId != null && parsedAmount != null &&
                        parsedAmount > 0 && parsedAmount <= 9_007_199_254_740_991L && expenseDescription.length <= 500,
                        onClick = {
                            val requestKey = expenseRequestKey ?: UUID.randomUUID().toString()
                            expenseRequestKey = requestKey
                            scope.launch {
                                expenseSaving = true
                                expenseMessage = null
                                try {
                                    repository.recordExpense(storeId, expenseAccountId!!, expenseCategory,
                                        parsedAmount!!, expenseMethod, expenseDescription, requestKey)
                                    expenseRequestKey = null
                                    expenseAmount = ""; expenseDescription = ""
                                    expenseMessage = "Dépense confirmée par le serveur."
                                    refresh()
                                } catch (failure: Exception) {
                                    expenseMessage = failure.message ?: "Échec. Réessayez avec la même clé."
                                } finally { expenseSaving = false }
                            }
                        }) { Text(if (expenseSaving) "Enregistrement…" else "Confirmer la dépense") }
                    Text("Le Worker vérifie le magasin, le compte et le moyen de paiement avant écriture.",
                        style = MaterialTheme.typography.bodySmall)
                }
            }
        }

        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Réception achat / entrée en stock", style = MaterialTheme.typography.titleLarge)
                    val suppliers = snapshot?.suppliers?.filter { it.status == "ACTIVE" }.orEmpty()
                    TextButton(onClick = { purchaseSupplierMenu = true }, enabled = suppliers.isNotEmpty()) {
                        Text(suppliers.firstOrNull { it.supplierId == purchaseSupplierId }?.displayName ?: "Choisir un fournisseur")
                    }
                    DropdownMenu(expanded = purchaseSupplierMenu, onDismissRequest = { purchaseSupplierMenu = false }) {
                        suppliers.forEach { supplier ->
                            DropdownMenuItem(text = { Text(supplier.displayName) },
                                onClick = { purchaseSupplierId = supplier.supplierId; purchaseSupplierMenu = false })
                        }
                    }
                    purchaseLines.forEachIndexed { index, line ->
                        Text("Article ${index + 1}", style = MaterialTheme.typography.titleSmall)
                        val product = localProducts.firstOrNull { it.id == line.localProductId }
                        TextButton(onClick = { purchaseLineMenus = purchaseLineMenus + index },
                            enabled = localProducts.isNotEmpty()) {
                            Text(product?.let { "${it.code} · ${it.name}" } ?: "Choisir un produit local")
                        }
                        DropdownMenu(expanded = index in purchaseLineMenus,
                            onDismissRequest = { purchaseLineMenus = purchaseLineMenus - index }) {
                            localProducts.forEach { item ->
                                DropdownMenuItem(text = { Text("${item.code} · ${item.name}") },
                                    onClick = {
                                        purchaseLines[index] = line.copy(localProductId = item.id)
                                        purchaseLineMenus = purchaseLineMenus - index
                                    })
                            }
                        }
                        OutlinedTextField(line.quantityText, { value ->
                            purchaseLines[index] = line.copy(quantityText = value.filter(Char::isDigit))
                        }, label = { Text("Quantité") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                        OutlinedTextField(line.unitCostText, { value ->
                            purchaseLines[index] = line.copy(unitCostText = value.filter(Char::isDigit))
                        }, label = { Text("Coût unitaire (MGA)") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                        if (purchaseLines.size > 1) {
                            TextButton(onClick = { purchaseLines.removeAt(index) }) { Text("Supprimer cette ligne") }
                        }
                    }
                    TextButton(onClick = { if (purchaseLines.size < 100) purchaseLines.add(PurchaseDraftLine()) },
                        enabled = purchaseLines.size < 100) { Text("Ajouter un article") }
                    purchaseMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                    val validLines = purchaseLines.mapNotNull { line ->
                        val q = line.quantityText.toIntOrNull()
                        val cost = line.unitCostText.toLongOrNull()
                        if (line.localProductId > 0 && q != null && q > 0 && cost != null && cost >= 0)
                            LocalPurchaseLineInput(line.localProductId, q, cost) else null
                    }
                    Button(enabled = !purchaseSaving && purchaseSupplierId != null &&
                        validLines.size == purchaseLines.size && validLines.map { it.localProductId }.distinct().size == validLines.size,
                        onClick = {
                            val requestKey = purchaseRequestKey ?: UUID.randomUUID().toString()
                            purchaseRequestKey = requestKey
                            scope.launch {
                                purchaseSaving = true
                                purchaseMessage = null
                                try {
                                    repository.createPurchase(storeId, purchaseSupplierId!!, validLines, requestKey)
                                    purchaseRequestKey = null
                                    purchaseSupplierId = null
                                    purchaseLines.clear()
                                    purchaseLines.add(PurchaseDraftLine())
                                    purchaseMessage = "Achat réceptionné côté serveur ; stock mis à jour."
                                    refresh()
                                } catch (failure: Exception) {
                                    purchaseMessage = failure.message ?: "Échec. Vérifiez le mapping UUID Worker et réessayez."
                                } finally { purchaseSaving = false }
                            }
                        }) { Text(if (purchaseSaving) "Réception…" else "Confirmer la réception") }
                    Text("Les produits doivent déjà avoir un UUID Worker associé. Aucun identifiant local numérique n’est envoyé au serveur.",
                        style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Paiement fournisseur", style = MaterialTheme.typography.titleLarge)
                    val outstandingPurchases = snapshot?.purchases?.filter { it.outstandingMga > 0 }.orEmpty()
                    TextButton(onClick = { paymentPurchaseMenu = true }, enabled = outstandingPurchases.isNotEmpty()) {
                        Text(outstandingPurchases.firstOrNull { it.purchaseId == paymentPurchaseId }?.let {
                            "${it.purchaseNumber} · reste ${money.format(it.outstandingMga)} MGA"
                        } ?: "Choisir un achat avec solde")
                    }
                    DropdownMenu(expanded = paymentPurchaseMenu, onDismissRequest = { paymentPurchaseMenu = false }) {
                        outstandingPurchases.forEach { purchase ->
                            DropdownMenuItem(text = { Text("${purchase.purchaseNumber} · ${purchase.supplierName} · ${money.format(purchase.outstandingMga)} MGA") },
                                onClick = { paymentPurchaseId = purchase.purchaseId; paymentPurchaseMenu = false })
                        }
                    }
                    val activeAccounts = snapshot?.accounts?.filter { it.status == "ACTIVE" }.orEmpty()
                    TextButton(onClick = { paymentAccountMenu = true }, enabled = activeAccounts.isNotEmpty()) {
                        Text(activeAccounts.firstOrNull { it.accountId == paymentAccountId }?.accountName ?: "Choisir le compte de paiement")
                    }
                    DropdownMenu(expanded = paymentAccountMenu, onDismissRequest = { paymentAccountMenu = false }) {
                        activeAccounts.forEach { account ->
                            DropdownMenuItem(text = { Text("${account.accountName} · ${account.accountType}") },
                                onClick = { paymentAccountId = account.accountId; paymentAccountMenu = false })
                        }
                    }
                    OutlinedTextField(paymentAmount, { paymentAmount = it.filter(Char::isDigit) },
                        label = { Text("Montant payé (MGA)") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                    TextButton(onClick = { paymentMethodMenu = true }) { Text("Mode : $paymentMethod") }
                    DropdownMenu(expanded = paymentMethodMenu, onDismissRequest = { paymentMethodMenu = false }) {
                        listOf("CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","OTHER").forEach { method ->
                            DropdownMenuItem(text = { Text(method) }, onClick = { paymentMethod = method; paymentMethodMenu = false })
                        }
                    }
                    OutlinedTextField(paymentNote, { paymentNote = it }, label = { Text("Note (facultatif)") },
                        modifier = Modifier.fillMaxWidth())
                    paymentMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                    val paymentValue = paymentAmount.toLongOrNull()
                    val selectedPurchase = outstandingPurchases.firstOrNull { it.purchaseId == paymentPurchaseId }
                    Button(enabled = !paymentSaving && selectedPurchase != null && paymentAccountId != null &&
                        paymentValue != null && paymentValue > 0 && paymentValue <= (selectedPurchase?.outstandingMga ?: 0L) &&
                        paymentNote.length <= 500,
                        onClick = {
                            val requestKey = paymentRequestKey ?: UUID.randomUUID().toString()
                            paymentRequestKey = requestKey
                            scope.launch {
                                paymentSaving = true
                                paymentMessage = null
                                try {
                                    repository.recordSupplierPayment(storeId, paymentPurchaseId!!, paymentAccountId!!,
                                        paymentValue!!, paymentMethod, paymentNote, requestKey)
                                    paymentRequestKey = null
                                    paymentAmount = ""; paymentNote = ""
                                    paymentMessage = "Paiement fournisseur confirmé par le serveur."
                                    refresh()
                                } catch (failure: Exception) {
                                    paymentMessage = failure.message ?: "Échec. Réessayez avec la même clé."
                                } finally { paymentSaving = false }
                            }
                        }) { Text(if (paymentSaving) "Paiement…" else "Confirmer le paiement") }
                    Text("Le Worker refuse tout dépassement du solde restant et tout compte incompatible avec le moyen de paiement.",
                        style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        snapshot?.let { data ->
            item { Text("Comptes financiers", style = MaterialTheme.typography.titleLarge) }
            if (currentRole == "ADMIN") {
                item {
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("Créer un compte financier", style = MaterialTheme.typography.titleMedium)
                            OutlinedTextField(newAccountName, { newAccountName = it },
                                label = { Text("Nom du compte") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                            Box {
                                OutlinedButton(onClick = { newAccountTypeMenu = true }) { Text("Type : " + newAccountType) }
                                DropdownMenu(expanded = newAccountTypeMenu, onDismissRequest = { newAccountTypeMenu = false }) {
                                    listOf("CASH", "MVOLA", "ORANGE_MONEY", "AIRTEL_MONEY", "BANK", "OTHER").forEach { type ->
                                        DropdownMenuItem(text = { Text(type) }, onClick = {
                                            newAccountType = type; newAccountTypeMenu = false
                                        })
                                    }
                                }
                            }
                            Button(enabled = !accountSaving && newAccountName.isNotBlank(), onClick = {
                                scope.launch {
                                    accountSaving = true; accountMessage = null
                                    try {
                                        repository.createFinancialAccount(storeId, newAccountType, newAccountName, newAccountId)
                                        newAccountName = ""
                                        newAccountId = UUID.randomUUID().toString()
                                        accountMessage = "Compte créé. ADMIN doit maintenant définir son solde initial."
                                        refresh()
                                    } catch (failure: Exception) {
                                        accountMessage = failure.message ?: "Création du compte impossible."
                                    } finally { accountSaving = false }
                                }
                            }) { Text(if (accountSaving) "Création…" else "Créer le compte") }
                            accountMessage?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
            }
            if (data.accounts.isEmpty()) {
                item { Text("Aucun compte financier actif ou enregistré.") }
            }
            items(data.accounts, key = { it.accountId }) { account ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(account.accountName, style = MaterialTheme.typography.titleMedium)
                        Text(account.accountType + " · " + account.status + " · " + account.storeId)
                        Text(money.format(account.balanceMga) + " MGA", style = MaterialTheme.typography.titleLarge)
                        Text("Solde initial : " + account.openingBalanceStatus + " · " + money.format(account.openingBalanceMga) + " MGA")
                        if (currentRole == "ADMIN" && account.openingBalanceStatus == "PENDING_ADMIN") {
                            var openingAmountText by remember(account.accountId) { mutableStateOf("0") }
                            var openingReason by remember(account.accountId) { mutableStateOf("") }
                            var openingKey by remember(account.accountId) { mutableStateOf(UUID.randomUUID().toString()) }
                            OutlinedTextField(openingAmountText, { openingAmountText = it.filter(Char::isDigit) },
                                label = { Text("Solde initial (MGA)") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
                            OutlinedTextField(openingReason, { openingReason = it },
                                label = { Text("Motif obligatoire") }, modifier = Modifier.fillMaxWidth())
                            Button(enabled = !accountSaving && openingAmountText.toLongOrNull() != null && openingReason.isNotBlank(),
                                onClick = {
                                    val amount = openingAmountText.toLongOrNull() ?: return@Button
                                    scope.launch {
                                        accountSaving = true; accountMessage = null
                                        try {
                                            repository.setFinancialAccountOpeningBalance(account.accountId, account.storeId,
                                                amount, openingReason, openingKey, account.version)
                                            openingKey = UUID.randomUUID().toString()
                                            accountMessage = "Solde initial enregistré et verrouillé."
                                            refresh()
                                        } catch (failure: Exception) {
                                            accountMessage = failure.message ?: "Définition du solde initial impossible."
                                        } finally { accountSaving = false }
                                    }
                                }) { Text("Définir le solde initial") }
                        }
                        if (currentRole == "ADMIN" && account.openingBalanceStatus == "SET") {
                            var correctionDeltaText by remember(account.accountId) { mutableStateOf("") }
                            var correctionReason by remember(account.accountId) { mutableStateOf("") }
                            var correctionKey by remember(account.accountId) { mutableStateOf(UUID.randomUUID().toString()) }
                            OutlinedTextField(correctionDeltaText, {
                                correctionDeltaText = it.filterIndexed { index, char -> char.isDigit() || (index == 0 && char == '-') }
                            }, label = { Text("Correction signée (MGA), ex. -500") },
                                modifier = Modifier.fillMaxWidth(), singleLine = true)
                            OutlinedTextField(correctionReason, { correctionReason = it },
                                label = { Text("Motif de correction obligatoire") }, modifier = Modifier.fillMaxWidth())
                            Button(enabled = !accountSaving && correctionDeltaText.toLongOrNull()?.let { it != 0L } == true &&
                                correctionReason.isNotBlank(), onClick = {
                                val delta = correctionDeltaText.toLongOrNull() ?: return@Button
                                scope.launch {
                                    accountSaving = true; accountMessage = null
                                    try {
                                        repository.correctFinancialAccountOpening(account.accountId, account.storeId,
                                            delta, correctionReason, correctionKey, account.version)
                                        correctionKey = UUID.randomUUID().toString()
                                        correctionDeltaText = ""; correctionReason = ""
                                        accountMessage = "Correction enregistrée comme mouvement distinct."
                                        refresh()
                                    } catch (failure: Exception) {
                                        accountMessage = failure.message ?: "Correction impossible."
                                    } finally { accountSaving = false }
                                }
                            }) { Text("Enregistrer la correction") }
                        }
                        if (currentRole == "GERANT" && account.openingBalanceStatus != "SET") {
                            Text("Compte bloqué : solde initial à définir par ADMIN.",
                                color = MaterialTheme.colorScheme.error)
                        }
                        accountMessage?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    }
                }
            }
            item { Text("Fournisseurs", style = MaterialTheme.typography.titleLarge) }
            if (data.suppliers.isEmpty()) item { Text("Aucun fournisseur.") }
            items(data.suppliers, key = { it.supplierId }) { supplier ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(supplier.displayName, style = MaterialTheme.typography.titleMedium)
                        if (supplier.phone.isNotBlank()) Text(supplier.phone)
                        Text("Achats : ${money.format(supplier.purchasedMga)} MGA")
                        Text("Payé : ${money.format(supplier.paidMga)} MGA")
                        Text(
                            "Dette : ${money.format(supplier.outstandingMga)} MGA",
                            color = if (supplier.outstandingMga > 0) MaterialTheme.colorScheme.error
                                else MaterialTheme.colorScheme.primary,
                        )
                    }
                }
            }
            item { Text("Achats récents", style = MaterialTheme.typography.titleLarge) }
            if (data.purchases.isEmpty()) item { Text("Aucun achat enregistré pour $storeId.") }
            items(data.purchases, key = { it.purchaseId }) { purchase ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(purchase.purchaseNumber, style = MaterialTheme.typography.titleMedium)
                        Text(purchase.supplierName)
                        purchase.lines.forEach { line ->
                            Text("• ${line.productName} × ${line.quantity}")
                        }
                        Text("Total : ${money.format(purchase.totalMga)} MGA")
                        Text("Payé : ${money.format(purchase.paidMga)} MGA")
                        Text("Reste : ${money.format(purchase.outstandingMga)} MGA")
                    }
                }
            }
        }

        dailySnapshot?.let { daily ->
            item {
                Text("Clôture journalière · ${daily.businessDate}", style = MaterialTheme.typography.titleLarge)
                dailyActionMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                if (daily.blockedAccounts.isNotEmpty()) {
                    Text("Comptes bloqués : clôture du jour précédent non validée ou solde à rapprocher.",
                        color = MaterialTheme.colorScheme.error)
                }
            }
            if (daily.sessions.isEmpty()) item { Text("Aucune session de clôture disponible pour ce magasin.") }
            items(daily.sessions, key = { it.sessionId }) { closing ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(closing.accountName, style = MaterialTheme.typography.titleMedium)
                        Text("${closing.accountType} · ${closing.status} · ${closing.businessDate}")
                        Text("Ouverture attendue serveur : ${money.format(closing.openingBalanceMga)} MGA")
                        Text("État ouverture : ${closing.openingStatus}")
                        closing.openingCountedBalanceMga?.let { Text("Ouverture comptée : ${money.format(it)} MGA") }
                        closing.openingDifferenceMga?.let { Text("Écart ouverture : ${money.format(it)} MGA") }
                        if (currentRole == "GERANT" && closing.openingStatus in setOf("PENDING_GERANT_CONFIRMATION", "REJECTED")) {
                            var openingCountText by remember(closing.sessionId) {
                                mutableStateOf((closing.openingCountedBalanceMga ?: closing.openingBalanceMga).coerceAtLeast(0).toString())
                            }
                            OutlinedTextField(
                                value = openingCountText,
                                onValueChange = { openingCountText = it.filter(Char::isDigit) },
                                label = { Text("Solde réellement compté à l'ouverture (MGA)") },
                                modifier = Modifier.fillMaxWidth(),
                                singleLine = true,
                            )
                            Button(enabled = !dailySaving && openingCountText.toLongOrNull() != null, onClick = {
                                val amount = openingCountText.toLongOrNull() ?: return@Button
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.confirmDailyOpening(closing.sessionId, amount, closing.version)
                                        dailyActionMessage = "Ouverture confirmée. L'accès au compte dépend du contrôle serveur."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Confirmation d'ouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Confirmer l'ouverture") }
                        }
                        if (currentRole == "GERANT" && closing.openingStatus == "PENDING_ADMIN_VALIDATION") {
                            Text("Écart d'ouverture transmis à l'ADMIN : compte bloqué jusqu'à décision et ajustement.",
                                color = MaterialTheme.colorScheme.error)
                        }
                        if (currentRole == "ADMIN" && closing.openingStatus == "PENDING_ADMIN_VALIDATION") {
                            var openingRejectReason by remember(closing.sessionId) { mutableStateOf("") }
                            Button(enabled = !dailySaving, onClick = {
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.decideDailyOpening(closing.sessionId, "APPROVE", "", closing.version)
                                        dailyActionMessage = "Écart d'ouverture validé. CASH_ADJUSTMENT obligatoire."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Validation d'ouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Valider l'écart d'ouverture") }
                            OutlinedTextField(openingRejectReason, { openingRejectReason = it },
                                label = { Text("Motif de rejet de l'ouverture") }, modifier = Modifier.fillMaxWidth())
                            OutlinedButton(enabled = !dailySaving && openingRejectReason.isNotBlank(), onClick = {
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.decideDailyOpening(closing.sessionId, "REJECT", openingRejectReason, closing.version)
                                        dailyActionMessage = "Écart d'ouverture rejeté. Le GERANT doit recompter."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Rejet de l'ouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Rejeter l'ouverture") }
                        }
                        if (currentRole == "ADMIN" && closing.openingStatus == "PENDING_CASH_ADJUSTMENT") {
                            var openingAdjustmentReason by remember(closing.sessionId) { mutableStateOf("") }
                            var openingAdjustmentKey by remember(closing.sessionId) { mutableStateOf<String?>(null) }
                            Text("Ajustement d'ouverture obligatoire : ${money.format(kotlin.math.abs(closing.openingDifferenceMga ?: 0L))} MGA.")
                            OutlinedTextField(openingAdjustmentReason, { openingAdjustmentReason = it },
                                label = { Text("Motif de CASH_ADJUSTMENT ouverture") }, modifier = Modifier.fillMaxWidth())
                            Button(enabled = !dailySaving && openingAdjustmentReason.isNotBlank(), onClick = {
                                val requestKey = openingAdjustmentKey ?: UUID.randomUUID().toString()
                                openingAdjustmentKey = requestKey
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.recordDailyOpeningAdjustment(closing.sessionId, requestKey,
                                            openingAdjustmentReason, closing.version)
                                        openingAdjustmentKey = null
                                        dailyActionMessage = "Ajustement d'ouverture appliqué et vérifié."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Ajustement d'ouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text(if (dailySaving) "Ajustement…" else "Appliquer CASH_ADJUSTMENT ouverture") }
                        }
                        Text("Solde attendu serveur : ${money.format(closing.expectedBalanceMga)} MGA")
                        closing.countedBalanceMga?.let { Text("Solde compté : ${money.format(it)} MGA") }
                        closing.differenceMga?.let { Text("Écart : ${money.format(it)} MGA") }
                        if (currentRole == "GERANT" && closing.status == "OPEN" && closing.openingStatus == "CONFIRMED") {
                            var countedText by remember(closing.sessionId) {
                                mutableStateOf(closing.expectedBalanceMga.coerceAtLeast(0).toString())
                            }
                            var noMovement by remember(closing.sessionId) { mutableStateOf(false) }
                            OutlinedTextField(
                                value = countedText,
                                onValueChange = { countedText = it.filter(Char::isDigit) },
                                label = { Text("Solde réellement compté (MGA)") },
                                modifier = Modifier.fillMaxWidth(),
                                singleLine = true,
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Start) {
                                Checkbox(checked = noMovement, onCheckedChange = { noMovement = it })
                                Text("Aucun mouvement sur ce compte aujourd'hui", modifier = Modifier.padding(top = 12.dp))
                            }
                            Button(
                                enabled = !dailySaving && countedText.toLongOrNull() != null,
                                onClick = {
                                    val amount = countedText.toLongOrNull() ?: return@Button
                                    scope.launch {
                                        dailySaving = true
                                        dailyActionMessage = null
                                        try {
                                            repository.submitDailyClosing(closing.sessionId, amount, noMovement, closing.version)
                                            dailyActionMessage = "Clôture envoyée à l'ADMIN pour validation."
                                            refresh()
                                        } catch (failure: Exception) {
                                            dailyActionMessage = failure.message ?: "Échec de la soumission."
                                        } finally { dailySaving = false }
                                    }
                                },
                            ) { Text(if (dailySaving) "Envoi…" else "Soumettre la clôture") }
                            Text("Le Worker vérifie le solde et contrôle la confirmation AUCUN_MOUVEMENT.",
                                style = MaterialTheme.typography.bodySmall)
                        }
                        if (currentRole == "ADMIN" && closing.status == "CLOSING_SUBMITTED" && closing.openingStatus == "CONFIRMED") {
                            if (closing.differenceMga == 0L) {
                                Button(enabled = !dailySaving, onClick = {
                                    scope.launch {
                                        dailySaving = true
                                        dailyActionMessage = null
                                        try {
                                            repository.decideDailyClosing(closing.sessionId, "APPROVE", "", closing.version)
                                            dailyActionMessage = "Clôture approuvée."
                                            refresh()
                                        } catch (failure: Exception) {
                                            dailyActionMessage = failure.message ?: "Approbation impossible."
                                        } finally { dailySaving = false }
                                    }
                                }) { Text("Approuver la clôture") }
                            } else {
                                var adjustmentReason by remember(closing.sessionId) { mutableStateOf("") }
                                var adjustmentKey by remember(closing.sessionId) { mutableStateOf<String?>(null) }
                                Text("Un CASH_ADJUSTMENT obligatoire de ${money.format(kotlin.math.abs(closing.differenceMga ?: 0L))} MGA sera calculé par le Worker.")
                                OutlinedTextField(adjustmentReason, { adjustmentReason = it },
                                    label = { Text("Motif obligatoire de l'ajustement") }, modifier = Modifier.fillMaxWidth())
                                Button(enabled = !dailySaving && adjustmentReason.isNotBlank(), onClick = {
                                    val requestKey = adjustmentKey ?: UUID.randomUUID().toString()
                                    adjustmentKey = requestKey
                                    scope.launch {
                                        dailySaving = true
                                        dailyActionMessage = null
                                        try {
                                            repository.recordDailyCashAdjustment(closing.sessionId, requestKey,
                                                adjustmentReason, closing.version)
                                            adjustmentKey = null
                                            dailyActionMessage = "CASH_ADJUSTMENT appliqué. Vérifiez le solde puis approuvez la clôture."
                                            refresh()
                                        } catch (failure: Exception) {
                                            dailyActionMessage = failure.message ?: "Ajustement impossible."
                                        } finally { dailySaving = false }
                                    }
                                }) { Text(if (dailySaving) "Ajustement…" else "Appliquer CASH_ADJUSTMENT") }
                            }
                            var rejectReason by remember(closing.sessionId) { mutableStateOf("") }
                            OutlinedTextField(rejectReason, { rejectReason = it }, label = { Text("Motif du rejet obligatoire") },
                                modifier = Modifier.fillMaxWidth())
                            OutlinedButton(enabled = !dailySaving && rejectReason.isNotBlank(), onClick = {
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.decideDailyClosing(closing.sessionId, "REJECT", rejectReason, closing.version)
                                        dailyActionMessage = "Clôture rejetée avec motif."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Rejet impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Rejeter") }
                        }
                        if (currentRole == "GERANT" && closing.status == "REJECTED" && closing.openingStatus == "CONFIRMED") {
                            var reopenReason by remember(closing.sessionId) { mutableStateOf("") }
                            var reopenRequestId by remember(closing.sessionId) { mutableStateOf<String?>(null) }
                            OutlinedTextField(reopenReason, { reopenReason = it },
                                label = { Text("Motif de demande de réouverture") }, modifier = Modifier.fillMaxWidth())
                            OutlinedButton(enabled = !dailySaving && reopenReason.isNotBlank(), onClick = {
                                val requestId = reopenRequestId ?: UUID.randomUUID().toString()
                                reopenRequestId = requestId
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.requestDailyReopen(closing.sessionId, reopenReason, requestId)
                                        reopenRequestId = null
                                        dailyActionMessage = "Demande de réouverture envoyée à l'ADMIN."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Demande de réouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Demander une réouverture") }
                        }
                    }
                }
            }
            if (currentRole == "ADMIN" && daily.reopenRequests.isNotEmpty()) {
                item { Text("Demandes de réouverture", style = MaterialTheme.typography.titleMedium) }
                items(daily.reopenRequests, key = { it.requestId }) { request ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("Magasin ${request.storeId} · ${request.businessDate}")
                            Text("Motif GERANT : ${request.reason}")
                            var rejectReason by remember(request.requestId) { mutableStateOf("") }
                            Button(enabled = !dailySaving, onClick = {
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.decideDailyReopen(request.requestId, "APPROVE")
                                        dailyActionMessage = "Réouverture approuvée : nouveau dossier créé."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Approbation de réouverture impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Approuver la réouverture") }
                            OutlinedTextField(rejectReason, { rejectReason = it },
                                label = { Text("Motif de refus") }, modifier = Modifier.fillMaxWidth())
                            OutlinedButton(enabled = !dailySaving && rejectReason.isNotBlank(), onClick = {
                                scope.launch {
                                    dailySaving = true
                                    dailyActionMessage = null
                                    try {
                                        repository.decideDailyReopen(request.requestId, "REJECT", rejectReason)
                                        dailyActionMessage = "Demande de réouverture refusée."
                                        refresh()
                                    } catch (failure: Exception) {
                                        dailyActionMessage = failure.message ?: "Refus impossible."
                                    } finally { dailySaving = false }
                                }
                            }) { Text("Refuser la réouverture") }
                        }
                    }
                }
            }
        }
    }
}
