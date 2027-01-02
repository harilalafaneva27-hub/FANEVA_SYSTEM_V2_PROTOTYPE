package com.example.data.export

import com.example.data.repository.FinanceDashboardReport
import com.example.data.repository.FinanceExpenseCategoryRow
import com.example.data.repository.FinancePaymentMethodRow
import java.util.zip.ZipInputStream
import java.io.ByteArrayInputStream
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNotNull
import org.junit.Test

class FinanceReportExporterTest {
    private val report = FinanceDashboardReport(
        fromDate = "2026-12-01",
        toDate = "2026-12-31",
        receiptsMga = 125000,
        operatingOutflowsMga = 45000,
        adjustmentsInMga = 2000,
        adjustmentsOutMga = 500,
        transferInMga = 10000,
        transferOutMga = 10000,
        supplierOutstandingMga = 30000,
        customerReceivablesMga = 18000,
        pendingDailyClosings = 2,
        expenseBreakdown = listOf(FinanceExpenseCategoryRow("A1", "LOYER", 25000, 1)),
        paymentMethodBreakdown = listOf(
            FinancePaymentMethodRow("A1", "EXPENSE", "OUTFLOW", "CHEQUE", "BANK", 12000, 1),
            FinancePaymentMethodRow("A1", "EXPENSE", "OUTFLOW", "VIREMENT", "BANK", 8000, 1)
        )
    )

    @Test
    fun xlsxContainsValidWorkbookPartsAndReportValues() {
        val bytes = FinanceReportExporter.toXlsx(report, "A1")
        assertTrue(bytes.isNotEmpty())
        val entries = mutableMapOf<String, String>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                entries[entry.name] = zip.readBytes().toString(Charsets.UTF_8)
            }
        }
        assertNotNull(entries["[Content_Types].xml"])
        assertNotNull(entries["xl/workbook.xml"])
        val sheet = entries["xl/worksheets/sheet1.xml"] ?: error("WORKSHEET_MISSING")
        assertTrue(sheet.contains("125000"))
        assertTrue(sheet.contains("CHEQUE"))
        assertTrue(sheet.contains("VIREMENT"))
        assertTrue(sheet.contains("LOYER"))
    }

    @Test
    fun pdfPaginationKeepsEveryReportRowAcrossPages() {
        val rows = (1..100).map { index ->
            FinanceReportExporter.FinancePdfLine("Ligne $index")
        }
        val pages = FinanceReportExporter.paginateFinancePdfLines(rows, maxPageHeight = 150f)
        assertTrue(pages.size > 1)
        assertTrue(pages.flatten().map { it.label } == rows.map { it.label })
        assertTrue(pages.all { page ->
            page.sumOf { if (it.isHeading) 23.0 else 15.0 } <= 150.0
        })
    }
}
