package com.example.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp

@Composable
fun LoginScreen(
    modifier: Modifier = Modifier,
    workerConfigured: Boolean,
    authMessage: String?,
    enrolledDeviceId: String?,
    onLogin: (String, String, (String?) -> Unit) -> Unit,
    onEnrollDevice: ((String?) -> Unit) -> Unit,
    onBootstrapFirstOwner: (String, String, String, String, (String?) -> Unit) -> Unit,
    onRecoverAdminDevice: (String, String, String, (String?) -> Unit) -> Unit,
) {
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var showOwnerSetup by remember { mutableStateOf(false) }
    var bootstrapCode by remember { mutableStateOf("") }
    var ownerUsername by remember { mutableStateOf("") }
    var ownerPassword by remember { mutableStateOf("") }
    var displayName by remember { mutableStateOf("") }
    var showDeviceRecovery by remember { mutableStateOf(false) }
    var recoveryCode by remember { mutableStateOf("") }
    var recoveryUsername by remember { mutableStateOf("") }
    var recoveryPassword by remember { mutableStateOf("") }
    var localMessage by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Text("FANEVA SYSTEM V2", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(12.dp))
        Text("Authentification serveur obligatoire", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(8.dp))
        Text(
            if (workerConfigured) {
                "La connexion est envoyée au Worker HTTPS configuré. Aucun compte local ne peut ouvrir une session."
            } else {
                "Réseau désactivé : aucune origine HTTPS Worker vérifiée n'est configurée. Aucun appel réseau ne sera effectué."
            },
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.testTag("server_auth_required")
        )
        Spacer(Modifier.height(16.dp))
        OutlinedTextField(
            value = username,
            onValueChange = { username = it },
            label = { Text("Identifiant") },
            singleLine = true,
            enabled = workerConfigured && !busy,
            modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text("Mot de passe") },
            visualTransformation = PasswordVisualTransformation(),
            singleLine = true,
            enabled = workerConfigured && !busy,
            modifier = Modifier.fillMaxWidth()
        )
        Button(
            onClick = {
                busy = true
                localMessage = null
                onLogin(username, password) { error ->
                    busy = false
                    localMessage = error
                    if (error == null) password = ""
                }
            },
            enabled = workerConfigured && !busy && username.isNotBlank() && password.isNotEmpty(),
            modifier = Modifier.fillMaxWidth()
        ) { Text(if (busy) "Connexion..." else "Se connecter") }

        Spacer(Modifier.height(20.dp))
        TextButton(
            onClick = { showOwnerSetup = !showOwnerSetup },
            enabled = workerConfigured && !busy
        ) {
            Text(if (showOwnerSetup) "Masquer l'initialisation du premier ADMIN" else "Initialiser le premier ADMIN (étape explicite)")
        }

        if (showOwnerSetup) {
            Spacer(Modifier.height(8.dp))
            Text(
                "Étape 1 — Enregistrer cet appareil. Cette action ne crée pas encore de compte ADMIN.",
                style = MaterialTheme.typography.bodyMedium
            )
            Button(
                onClick = {
                    busy = true
                    localMessage = null
                    onEnrollDevice { result ->
                        busy = false
                        localMessage = if (result == null) "Échec de l'enrôlement." else "Appareil enrôlé en attente de validation : $result"
                    }
                },
                enabled = workerConfigured && !busy && enrolledDeviceId == null,
                modifier = Modifier.fillMaxWidth()
            ) { Text("Enregistrer cet appareil") }

            if (enrolledDeviceId != null) {
                Text("Appareil en attente de validation : $enrolledDeviceId", style = MaterialTheme.typography.bodySmall)
                Spacer(Modifier.height(8.dp))
                Text(
                    "Étape 2 — Initialiser explicitement le premier ADMIN. Le code bootstrap est à usage unique.",
                    style = MaterialTheme.typography.bodyMedium
                )
                OutlinedTextField(
                    value = bootstrapCode,
                    onValueChange = { bootstrapCode = it },
                    label = { Text("Code Owner Bootstrap") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = ownerUsername,
                    onValueChange = { ownerUsername = it },
                    label = { Text("Identifiant ADMIN") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = ownerPassword,
                    onValueChange = { ownerPassword = it },
                    label = { Text("Mot de passe ADMIN (12–128 caractères)") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = displayName,
                    onValueChange = { displayName = it },
                    label = { Text("Nom affiché") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                Button(
                    onClick = {
                        busy = true
                        localMessage = null
                        onBootstrapFirstOwner(bootstrapCode, ownerUsername, ownerPassword, displayName) { error ->
                            busy = false
                            localMessage = error
                            if (error == null) {
                                bootstrapCode = ""
                                ownerPassword = ""
                            }
                        }
                    },
                    enabled = !busy && bootstrapCode.isNotBlank() && ownerUsername.isNotBlank() &&
                        ownerPassword.isNotEmpty() && displayName.isNotBlank(),
                    modifier = Modifier.fillMaxWidth()
                ) { Text(if (busy) "Initialisation..." else "Créer le premier ADMIN") }
            }
        }

        Spacer(Modifier.height(12.dp))
        TextButton(
            onClick = { showDeviceRecovery = !showDeviceRecovery },
            enabled = workerConfigured && !busy
        ) {
            Text(if (showDeviceRecovery) "Masquer la récupération ADMIN" else "Récupérer l'accès ADMIN sur cet appareil")
        }

        if (showDeviceRecovery) {
            Text(
                "Procédure distincte de l'initialisation du premier ADMIN. Elle conserve le compte ADMIN existant et exige un code de récupération à usage unique.",
                style = MaterialTheme.typography.bodyMedium
            )
            if (enrolledDeviceId == null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    "Étape 1 — Enregistrer explicitement cet appareil comme PENDING. Le serveur ne l'active pas encore.",
                    style = MaterialTheme.typography.bodySmall
                )
                Button(
                    onClick = {
                        busy = true
                        localMessage = null
                        onEnrollDevice { result ->
                            busy = false
                            localMessage = if (result == null) "Échec de l'enrôlement." else "Appareil en attente : $result"
                        }
                    },
                    enabled = workerConfigured && !busy,
                    modifier = Modifier.fillMaxWidth()
                ) { Text("Enregistrer cet appareil pour récupération") }
            } else {
                Text("Appareil PENDING : $enrolledDeviceId", style = MaterialTheme.typography.bodySmall)
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = recoveryCode,
                    onValueChange = { recoveryCode = it },
                    label = { Text("Code de récupération ADMIN (usage unique)") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = recoveryUsername,
                    onValueChange = { recoveryUsername = it },
                    label = { Text("Identifiant ADMIN existant") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = recoveryPassword,
                    onValueChange = { recoveryPassword = it },
                    label = { Text("Mot de passe ADMIN existant") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                Button(
                    onClick = {
                        busy = true
                        localMessage = null
                        onRecoverAdminDevice(recoveryCode, recoveryUsername, recoveryPassword) { error ->
                            busy = false
                            localMessage = error
                            if (error == null) {
                                recoveryCode = ""
                                recoveryPassword = ""
                            }
                        }
                    },
                    enabled = workerConfigured && !busy && recoveryCode.isNotBlank() &&
                        recoveryUsername.isNotBlank() && recoveryPassword.isNotEmpty(),
                    modifier = Modifier.fillMaxWidth()
                ) { Text(if (busy) "Récupération..." else "Récupérer l'accès ADMIN") }
            }
        }

        val message = localMessage ?: authMessage
        if (!message.isNullOrBlank()) {
            Spacer(Modifier.height(12.dp))
            Text(message, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }
}
