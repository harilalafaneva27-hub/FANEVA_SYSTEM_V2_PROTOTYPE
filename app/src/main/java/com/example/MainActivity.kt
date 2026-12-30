package com.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import com.example.data.local.FanevaDatabase
import com.example.data.repository.AuthRepository
import com.example.data.repository.EncryptedWorkerSessionCredentials
import com.example.data.repository.FanevaRepository
import com.example.data.repository.SignedWorkerAuthGateway
import com.example.data.repository.SyncRepositoryImpl
import com.example.data.repository.WorkerV1SyncCoordinator
import com.example.data.repository.WorkerBackedAuthRepository
import com.example.data.repository.WorkerFinanceRepository
import com.example.data.repository.RemoteIdentityMappingStore
import com.example.data.security.DeviceRequestSigner
import com.example.data.security.WorkerAuthResponseParser
import com.example.data.security.WorkerAuthTransport
import com.example.data.security.WorkerSessionStore
import com.example.ui.FanevaViewModel
import com.example.ui.navigation.FanevaApp
import com.example.ui.theme.FanevaTheme

class MainActivity : ComponentActivity() {

    private val financeRepository by lazy {
        run {
            val database = FanevaDatabase.getDatabase(applicationContext, lifecycleScope)
            WorkerFinanceRepository(
                applicationContext,
                BuildConfig.WORKER_BASE_URL,
                identityMappings = RemoteIdentityMappingStore(database),
                productDao = database.productDao(),
            )
        }
    }

    private val viewModel: FanevaViewModel by viewModels {
        object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T {
                val database = FanevaDatabase.getDatabase(applicationContext, lifecycleScope)
                val fanevaRepository = FanevaRepository(database)
                val syncRepository = SyncRepositoryImpl(
                    database.pendingSyncDao(),
                    database.syncCursorDao(),
                    workerV1Sync = WorkerV1SyncCoordinator(
                        applicationContext,
                        database,
                        BuildConfig.WORKER_BASE_URL
                    ),
                    workerBaseUrl = BuildConfig.WORKER_BASE_URL,
                    workerSyncEnabled = BuildConfig.WORKER_SYNC_ENABLED,
                    database = database,
                )

                // No default/staging URL. Invalid or empty configuration leaves auth networking disabled.
                val workerAuth = BuildConfig.WORKER_SYNC_ENABLED
                    .takeIf { it }
                    ?.let { BuildConfig.WORKER_BASE_URL.takeIf(String::isNotBlank) }
                    ?.let { origin ->
                        runCatching {
                            val transport = WorkerAuthTransport(origin, DeviceRequestSigner())
                            WorkerBackedAuthRepository(
                                gateway = SignedWorkerAuthGateway(transport),
                                credentials = EncryptedWorkerSessionCredentials(
                                    WorkerSessionStore(applicationContext)
                                ),
                                parser = WorkerAuthResponseParser(),
                            )
                        }.getOrNull()
                    }
                val authRepository = AuthRepository(workerAuth)
                return FanevaViewModel(fanevaRepository, syncRepository, authRepository) as T
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            FanevaTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    FanevaApp(viewModel = viewModel, financeRepository = financeRepository)
                }
            }
        }
    }
}
