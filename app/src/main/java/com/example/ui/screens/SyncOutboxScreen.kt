package com.example.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.ui.FanevaViewModel
import com.example.ui.components.RoleBadge
import com.example.ui.theme.*
import java.text.SimpleDateFormat
import java.util.*

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SyncOutboxScreen(
    viewModel: FanevaViewModel,
    onNavigateBack: () -> Unit,
    modifier: Modifier = Modifier
) {
    val currentRole by viewModel.currentRole.collectAsStateWithLifecycle()
    val isOnline by viewModel.isOnline.collectAsStateWithLifecycle()
    val pendingOperations by viewModel.pendingOperations.collectAsStateWithLifecycle()
    val pendingCount by viewModel.pendingCount.collectAsStateWithLifecycle()
    val syncCursor by viewModel.syncCursor.collectAsStateWithLifecycle()
    val isSyncing by viewModel.isSyncing.collectAsStateWithLifecycle()
    val syncMessage by viewModel.syncMessage.collectAsStateWithLifecycle()
    val quarantineReadbacks by viewModel.quarantineReadbacks.collectAsStateWithLifecycle()

    var expandedOpId by remember { mutableStateOf<String?>(null) }
    var replacementDialogMutationId by remember { mutableStateOf<String?>(null) }
    var replacementKind by remember { mutableStateOf("STOCK_SET") }
    var replacementFields by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var replacementFeedback by remember { mutableStateOf<String?>(null) }
    var replacementSubmitting by remember { mutableStateOf(false) }
    val lastSyncTime = syncCursor?.lastSyncTimestamp ?: 0L
    val dateFormat = SimpleDateFormat("dd/MM/yyyy HH:mm:ss", Locale.getDefault())
    val formattedLastSync = if (lastSyncTime > 0) dateFormat.format(Date(lastSyncTime)) else "Aucune synchronisation"

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("Synchronisation & Outbox", fontWeight = FontWeight.Bold, fontSize = 18.sp)
                            RoleBadge(role = currentRole)
                        }
                        Text("Architecture Hors-Ligne & File d'attente locale", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onNavigateBack) {
                        Icon(Icons.Default.ArrowBack, contentDescription = "Retour")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.surface)
            )
        },
        modifier = modifier
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp),
            contentPadding = PaddingValues(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            // Connectivity Status Banner
            item {
                Card(
                    shape = RoundedCornerShape(14.dp),
                    colors = CardDefaults.cardColors(
                        containerColor = if (isOnline) MaterialTheme.colorScheme.surface else FanevaAmber.copy(alpha = 0.15f)
                    ),
                    elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(12.dp)
                                        .clip(CircleShape)
                                        .background(if (isOnline) FanevaEmerald else FanevaAmber)
                                )
                                Text(
                                    text = if (isOnline) "Connexion Staging Active" else "Mode Hors-Ligne (Données locales protégées)",
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 15.sp,
                                    color = if (isOnline) MaterialTheme.colorScheme.onSurface else FanevaAmberDark
                                )
                            }
                            Switch(
                                checked = isOnline,
                                onCheckedChange = { viewModel.toggleNetwork(it) },
                                modifier = Modifier.testTag("toggle_network_switch")
                            )
                        }

                        Text(
                            text = "Curseur de Synchronisation : #${syncCursor?.lastCursor ?: 0} • Dernier sync : $formattedLastSync",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Text(
                            text = "URL Staging Worker : ${syncCursor?.stagingApiUrl ?: ""}",
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )

                        if (syncMessage != null) {
                            Surface(
                                shape = RoundedCornerShape(8.dp),
                                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.5f)
                            ) {
                                Text(
                                    text = syncMessage ?: "",
                                    fontSize = 12.sp,
                                    modifier = Modifier.padding(8.dp)
                                )
                            }
                        }

                        // Trigger Manual Sync Action
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Button(
                                onClick = { viewModel.triggerManualSync { } },
                                enabled = !isSyncing,
                                colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.primary),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("manual_sync_button")
                            ) {
                                if (isSyncing) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), color = Color.White)
                                    Spacer(modifier = Modifier.width(8.dp))
                                    Text("Synchronisation...")
                                } else {
                                    Icon(Icons.Default.CloudSync, contentDescription = null)
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text("Synchroniser maintenant", fontWeight = FontWeight.Bold)
                                }
                            }

                            OutlinedButton(
                                onClick = { viewModel.purgeSyncedOutbox() },
                                shape = RoundedCornerShape(10.dp)
                            ) {
                                Text("Purger synchro")
                            }
                        }
                    }
                }
            }

            // Section title: Pending Mutations in Outbox
            item {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "File d'attente Outbox (${pendingOperations.size} opérations)",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold
                    )
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = if (pendingCount > 0) FanevaAmber.copy(alpha = 0.2f) else FanevaEmerald.copy(alpha = 0.15f)
                    ) {
                        Text(
                            text = if (pendingCount > 0) "$pendingCount à traiter" else "File propre",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            color = if (pendingCount > 0) FanevaAmberDark else FanevaEmeraldDark,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                        )
                    }
                }
            }

            if (pendingOperations.isEmpty()) {
                item {
                    Card(
                        shape = RoundedCornerShape(12.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(36.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = "Aucune opération en attente dans la file locale",
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            } else {
                items(pendingOperations, key = { it.mutationId }) { op ->
                    val isExpanded = expandedOpId == op.mutationId
                    val isPending = op.status == "PENDING"
                    val isSynced = op.status == "SYNCED"

                    Card(
                        shape = RoundedCornerShape(12.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { expandedOpId = if (isExpanded) null else op.mutationId }
                    ) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(10.dp)
                                            .clip(CircleShape)
                                            .background(
                                                if (isPending) FanevaAmber
                                                else if (isSynced) FanevaEmerald
                                                else FanevaRed
                                            )
                                    )
                                    Text(
                                        text = "${op.action} ${op.entityType}",
                                        fontWeight = FontWeight.Bold,
                                        fontSize = 13.sp
                                    )
                                }

                                Surface(
                                    shape = RoundedCornerShape(6.dp),
                                    color = if (isPending) FanevaAmber.copy(alpha = 0.15f)
                                    else if (isSynced) FanevaEmerald.copy(alpha = 0.15f)
                                    else FanevaRed.copy(alpha = 0.15f)
                                ) {
                                    Text(
                                        text = op.status,
                                        fontSize = 10.sp,
                                        fontWeight = FontWeight.Bold,
                                        color = if (isPending) FanevaAmberDark else if (isSynced) FanevaEmeraldDark else FanevaRed,
                                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                    )
                                }
                            }

                            Spacer(modifier = Modifier.height(4.dp))
                            Text(
                                text = "Mutation ID: ${op.mutationId.take(8)}... • Idempotency: ${op.idempotencyKey.take(12)}...",
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )

                            AnimatedVisibility(visible = isExpanded) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 10.dp)
                                ) {
                                    HorizontalDivider()
                                    Spacer(modifier = Modifier.height(6.dp))
                                    if (op.status == "CONFLICT" || op.status == "REJECTED") {
                                        Text(
                                            text = if (op.status == "CONFLICT")
                                                "Conflit serveur : cette mutation est mise en quarantaine et ne sera pas renvoyée automatiquement. Réconciliation nécessaire avant toute nouvelle opération."
                                            else
                                                "Rejet serveur : cette mutation est conservée et ne sera pas renvoyée automatiquement. Corriger la cause avant de créer une nouvelle opération.",
                                            color = FanevaRed,
                                            fontSize = 11.sp
                                        )
                                        Spacer(modifier = Modifier.height(6.dp))
                                    }
                                    if (!op.lastError.isNullOrBlank()) {
                                        Text(
                                            text = "Dernière erreur : ${op.lastError}",
                                            color = MaterialTheme.colorScheme.error,
                                            fontSize = 11.sp
                                        )
                                        Spacer(modifier = Modifier.height(6.dp))
                                    }
                                    if ((op.status == "CONFLICT" || op.status == "REJECTED") &&
                                        currentRole == com.example.domain.model.UserRole.ADMIN) {
                                        val readbackState = quarantineReadbacks[op.mutationId]
                                        Button(
                                            onClick = { viewModel.readbackQuarantinedMutation(op.mutationId) },
                                            enabled = readbackState?.isLoading != true,
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            if (readbackState?.isLoading == true) {
                                                CircularProgressIndicator(
                                                    modifier = Modifier.size(16.dp),
                                                    strokeWidth = 2.dp
                                                )
                                                Spacer(modifier = Modifier.width(8.dp))
                                            }
                                            Text("Vérifier le résultat côté Worker")
                                        }
                                        readbackState?.readback?.let { result ->
                                            Surface(
                                                shape = RoundedCornerShape(8.dp),
                                                color = MaterialTheme.colorScheme.secondaryContainer,
                                                modifier = Modifier.fillMaxWidth()
                                            ) {
                                                Column(
                                                    modifier = Modifier.padding(10.dp),
                                                    verticalArrangement = Arrangement.spacedBy(3.dp)
                                                ) {
                                                    Text("Lecture serveur authentifiée", fontWeight = FontWeight.Bold, fontSize = 12.sp)
                                                    Text("Statut local : ${op.status} • distant : ${result.status}", fontSize = 12.sp)
                                                    if (result.status != op.status || result.error != op.lastError) {
                                                        Text(
                                                            "Écart local/serveur détecté : vérification métier obligatoire avant toute résolution.",
                                                            color = MaterialTheme.colorScheme.error,
                                                            fontSize = 10.sp
                                                        )
                                                    }
                                                    Text("Type/action : ${result.entityType} / ${result.action}", fontSize = 11.sp)
                                                    result.entityId?.let { Text("ID serveur : $it", fontSize = 11.sp) }
                                                    result.serverCursor?.let { Text("Curseur serveur : #$it", fontSize = 11.sp) }
                                                    result.version?.let { Text("Version : $it", fontSize = 11.sp) }
                                                    result.error?.let { Text("Erreur distante : $it", fontSize = 11.sp) }
                                                    Text("Créé côté serveur : ${result.createdAt}", fontSize = 10.sp)
                                                    Text(
                                                        "Cette lecture ne résout pas le conflit et ne renvoie aucune mutation.",
                                                        fontSize = 10.sp,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                                    )
                                                }
                                            }
                                        }
                                        readbackState?.error?.let { message ->
                                            Text(message, color = MaterialTheme.colorScheme.error, fontSize = 11.sp)
                                        }
                                        if (result.status == "REJECTED" || result.status == "CONFLICT") {
                                            OutlinedButton(
                                                onClick = {
                                                    replacementDialogMutationId = op.mutationId
                                                    replacementKind = when (result.entityType) {
                                                        "SALE" -> "SALE"
                                                        "TRANSFER" -> "TRANSFER"
                                                        "DEBT_PAYMENT" -> "DEBT_PAYMENT"
                                                        else -> "STOCK_SET"
                                                    }
                                                    replacementFields = emptyMap()
                                                    replacementFeedback = null
                                                    replacementSubmitting = false
                                                },
                                                modifier = Modifier.fillMaxWidth()
                                            ) {
                                                Text("Préparer une mutation corrigée (ADMIN)")
                                            }
                                        }
                                        Spacer(modifier = Modifier.height(8.dp))
                                    }
                                    if (currentRole != com.example.domain.model.UserRole.VENDEUR) {
                                        Text("Payload JSON :", fontWeight = FontWeight.SemiBold, fontSize = 11.sp)
                                        Surface(
                                            shape = RoundedCornerShape(6.dp),
                                            color = MaterialTheme.colorScheme.surfaceVariant,
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            Text(
                                                text = op.payloadJson,
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 10.sp,
                                                modifier = Modifier.padding(8.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

    replacementDialogMutationId?.let { originalMutationId ->
        val fields = when (replacementKind) {
            "SALE" -> listOf(
                "saleId" to "Nouvel UUID vente",
                "saleNumber" to "Numéro vente",
                "storeId" to "Magasin (A1–A5)",
                "saleType" to "Type (CASH ou CREDIT)",
                "customerLocalId" to "ID local client (facultatif)",
                "paidAmountMga" to "Montant payé (MGA)",
                "paymentMethod" to "Mode de paiement",
                "productLocalId" to "ID local produit",
                "quantity" to "Quantité",
            )
            "TRANSFER" -> listOf(
                "transferId" to "Nouvel UUID transfert",
                "productLocalId" to "ID local produit",
                "fromStoreId" to "Magasin source (A1–A5)",
                "toStoreId" to "Magasin destination (A1–A5)",
                "quantity" to "Quantité",
                "reason" to "Motif",
            )
            "DEBT_PAYMENT" -> listOf(
                "customerLocalId" to "ID local client",
                "storeId" to "Magasin (A1–A5)",
                "amountMga" to "Montant (MGA)",
                "paymentMethod" to "Mode de paiement",
                "note" to "Note",
            )
            else -> listOf(
                "productLocalId" to "ID local produit",
                "storeId" to "Magasin (A1–A5)",
                "absoluteQuantity" to "Nouvelle quantité absolue",
            )
        }
        AlertDialog(
            onDismissRequest = { if (!replacementSubmitting) replacementDialogMutationId = null },
            title = { Text("Préparer un remplacement contrôlé") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "ADMIN uniquement. Une nouvelle mutation sera créée dans l'Outbox; aucune donnée métier locale ne sera modifiée.",
                        style = MaterialTheme.typography.bodySmall
                    )
                    var typeMenuExpanded by remember { mutableStateOf(false) }
                    Box {
                        OutlinedButton(onClick = { typeMenuExpanded = true }, enabled = !replacementSubmitting) {
                            Text(when (replacementKind) {
                                "SALE" -> "Vente"
                                "TRANSFER" -> "Transfert"
                                "DEBT_PAYMENT" -> "Paiement dette"
                                else -> "Ajustement stock"
                            })
                        }
                        DropdownMenu(expanded = typeMenuExpanded, onDismissRequest = { typeMenuExpanded = false }) {
                            listOf("SALE", "TRANSFER", "STOCK_SET", "DEBT_PAYMENT").forEach { kind ->
                                DropdownMenuItem(
                                    text = { Text(when (kind) {
                                        "SALE" -> "Vente"
                                        "TRANSFER" -> "Transfert"
                                        "DEBT_PAYMENT" -> "Paiement dette"
                                        else -> "Ajustement stock"
                                    }) },
                                    onClick = {
                                        replacementKind = kind
                                        replacementFields = emptyMap()
                                        typeMenuExpanded = false
                                    }
                                )
                            }
                        }
                    }
                    fields.forEach { (key, label) ->
                        OutlinedTextField(
                            value = replacementFields[key].orEmpty(),
                            onValueChange = { value ->
                                replacementFields = replacementFields.toMutableMap().apply { put(key, value) }
                            },
                            label = { Text(label) },
                            singleLine = true,
                            enabled = !replacementSubmitting,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    replacementFeedback?.let { message ->
                        Text(message, color = if (message.startsWith("Préparé")) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error)
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !replacementSubmitting && replacementFeedback?.startsWith("Préparé") != true,
                    onClick = {
                        fun text(key: String) = replacementFields[key].orEmpty().trim()
                        fun long(key: String) = text(key).toLongOrNull()
                        fun int(key: String) = text(key).toIntOrNull()
                        val input = try {
                            when (replacementKind) {
                                "SALE" -> {
                                    val saleId = text("saleId")
                                    val saleNumber = text("saleNumber")
                                    val storeId = text("storeId")
                                    val saleType = text("saleType").uppercase()
                                    val customerId = text("customerLocalId").takeIf { it.isNotBlank() }?.toLongOrNull()
                                    val paid = long("paidAmountMga")
                                    val productId = long("productLocalId")
                                    val quantity = int("quantity")
                                    require(saleId.isNotBlank() && saleNumber.isNotBlank() && storeId.isNotBlank())
                                    require(paid != null && productId != null && quantity != null)
                                    require(text("customerLocalId").isBlank() || customerId != null)
                                    com.example.data.repository.OutboxReplacementPreparationService.LocalInput.Sale(
                                        saleId, saleNumber, storeId, saleType, customerId, paid,
                                        text("paymentMethod"),
                                        listOf(com.example.data.repository.OutboxReplacementPreparationService.LocalInput.LocalSaleItem(productId, quantity))
                                    )
                                }
                                "TRANSFER" -> {
                                    val productId = long("productLocalId")
                                    val quantity = int("quantity")
                                    require(productId != null && quantity != null)
                                    com.example.data.repository.OutboxReplacementPreparationService.LocalInput.Transfer(
                                        text("transferId"), productId, text("fromStoreId"), text("toStoreId"),
                                        quantity, text("reason")
                                    )
                                }
                                "DEBT_PAYMENT" -> {
                                    val customerId = long("customerLocalId")
                                    val amount = long("amountMga")
                                    require(customerId != null && amount != null)
                                    com.example.data.repository.OutboxReplacementPreparationService.LocalInput.DebtPayment(
                                        customerId, text("storeId"), amount, text("paymentMethod"), text("note")
                                    )
                                }
                                else -> {
                                    val productId = long("productLocalId")
                                    val quantity = int("absoluteQuantity")
                                    require(productId != null && quantity != null)
                                    com.example.data.repository.OutboxReplacementPreparationService.LocalInput.StockSet(
                                        productId, text("storeId"), quantity
                                    )
                                }
                            }
                        } catch (_: Exception) {
                            replacementFeedback = "Champs invalides ou incomplets : vérifiez les identifiants et nombres."
                            null
                        }
                        if (input != null) {
                            replacementSubmitting = true
                            viewModel.prepareQuarantinedReplacementFromLocalIds(originalMutationId, input) { result ->
                                replacementSubmitting = false
                                replacementFeedback = result.fold(
                                    onSuccess = { prepared ->
                                        "Préparé : ${prepared.entityType}/${prepared.action}. En attente d'un ACK Worker vérifié."
                                    },
                                    onFailure = { error ->
                                        "Échec : ${error.message ?: "validation refusée"}"
                                    }
                                )
                            }
                        }
                    }
                ) {
                    if (replacementSubmitting) CircularProgressIndicator(modifier = Modifier.size(16.dp))
                    else Text("Valider et préparer")
                }
            },
            dismissButton = {
                TextButton(onClick = { replacementDialogMutationId = null }) { Text("Fermer") }
            }
        )
    }
    }
}
