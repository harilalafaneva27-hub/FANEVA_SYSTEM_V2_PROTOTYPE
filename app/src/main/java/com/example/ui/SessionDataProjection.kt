package com.example.ui

import com.example.data.local.entity.ProductEntity
import com.example.data.local.entity.SaleEntity
import com.example.data.local.entity.StockMovementEntity
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession

/** UI-facing role projection; never exposes cached confidential fields to VENDEUR. */
internal object SessionDataProjection {
    fun products(rows: List<ProductEntity>, session: UserSession?): List<ProductEntity> {
        if (session == null) return emptyList()
        return if (session.role == UserRole.VENDEUR) {
            rows.map { it.copy(purchasePrice = 0.0) }
        } else rows
    }

    fun sales(rows: List<SaleEntity>, session: UserSession?): List<SaleEntity> {
        if (session == null) return emptyList()
        return if (session.role == UserRole.VENDEUR) {
            rows.filter { it.storeId in session.allowedStoreIds && it.sellerId == session.id }
        } else {
            rows.filter { it.storeId in session.allowedStoreIds }
        }
    }

    fun movements(rows: List<StockMovementEntity>, session: UserSession?): List<StockMovementEntity> {
        if (session == null || session.role == UserRole.VENDEUR) return emptyList()
        return rows.filter { movement ->
            listOfNotNull(movement.fromStoreId, movement.toStoreId).all { it in session.allowedStoreIds } &&
                (movement.fromStoreId != null || movement.toStoreId != null)
        }
    }
}
