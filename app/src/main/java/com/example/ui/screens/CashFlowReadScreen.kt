package com.example.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.example.data.repository.FinanceReadSnapshot
import com.example.data.repository.WorkerFinanceRepository
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale
import java.util.UUID

@Composable
fun CashFlowReadScreen(
    repository: WorkerFinanceRepository,
    storeId: String,
    allowedStoreIds: Set<String>,
    modifier: Modifier = Modifier,
) {
    var snapshot by remember { mutableStateOf<FinanceReadSnapshot?>(null) }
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
    val scope = rememberCoroutineScope()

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
            } catch (failure: Exception) {
                snapshot = null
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
                    val activeAccounts = snapshot?.accounts?.filter { it.status == "ACTIVE" }.orEmpty()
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
        snapshot?.let { data ->
            item { Text("Comptes financiers", style = MaterialTheme.typography.titleLarge) }
            if (data.accounts.isEmpty()) {
                item { Text("Aucun compte financier actif ou enregistré.") }
            }
            items(data.accounts, key = { it.accountId }) { account ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(account.accountName, style = MaterialTheme.typography.titleMedium)
                        Text("${account.accountType} · ${account.status} · ${account.storeId}")
                        Text("${money.format(account.balanceMga)} MGA", style = MaterialTheme.typography.titleLarge)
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
    }
}
