package com.example

import com.example.data.local.entity.ProductEntity
import com.example.data.local.entity.SaleEntity
import com.example.data.local.entity.StockMovementEntity
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import com.example.ui.SessionDataProjection
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionDataProjectionTest {
    private val vendor = UserSession(
        id = "usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        name = "Seller",
        email = "seller",
        role = UserRole.VENDEUR,
        defaultStoreId = "A1",
        allowedStoreIds = setOf("A1")
    )
    private val admin = vendor.copy(
        id = "usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        name = "Admin",
        role = UserRole.ADMIN,
        allowedStoreIds = setOf("A1", "A2")
    )

    @Test fun vendor_product_projection_redacts_cached_purchase_price() {
        val rows = listOf(
            ProductEntity(
                id = 1, code = "P1", name = "Produit", category = "Test",
                purchasePrice = 750.0, sellingPrice = 1200.0
            )
        )
        assertEquals(0.0, SessionDataProjection.products(rows, vendor).single().purchasePrice, 0.0)
        assertEquals(750.0, SessionDataProjection.products(rows, admin).single().purchasePrice, 0.0)
        assertEquals(emptyList<ProductEntity>(), SessionDataProjection.products(rows, null))
    }

    @Test fun vendor_sales_projection_contains_only_own_sales_in_granted_stores() {
        val rows = listOf(
            sale("sale-own", "A1", vendor.id),
            sale("sale-other-seller", "A1", admin.id),
            sale("sale-other-store", "A2", vendor.id)
        )
        assertEquals(listOf("sale-own"), SessionDataProjection.sales(rows, vendor).map { it.id })
        assertEquals(3, SessionDataProjection.sales(rows, admin).size)
        assertEquals(emptyList<SaleEntity>(), SessionDataProjection.sales(rows, null))
    }

    @Test fun vendor_never_receives_stock_movement_projection() {
        val rows = listOf(
            StockMovementEntity(
                id = "move-1", movementNumber = "M1", productId = 1,
                productName = "Produit", fromStoreId = "A1", toStoreId = "A2",
                quantity = 2, movementType = "TRANSFERT", referenceId = "ref-1",
                reason = "Test", performedBy = admin.id
            )
        )
        assertEquals(emptyList<StockMovementEntity>(), SessionDataProjection.movements(rows, vendor))
        assertEquals(1, SessionDataProjection.movements(rows, admin).size)
        assertEquals(emptyList<StockMovementEntity>(), SessionDataProjection.movements(rows, null))
    }

    private fun sale(id: String, store: String, seller: String) = SaleEntity(
        id = id,
        saleNumber = id,
        storeId = store,
        sellerId = seller,
        sellerName = seller,
        saleType = "CASH",
        totalAmount = 100.0,
        paidAmount = 100.0,
        remainingAmount = 0.0,
        paymentMethod = "CASH",
        idempotencyKey = "key-$id"
    )
}
