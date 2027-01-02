package com.example.data.export

import android.graphics.Paint
import android.graphics.pdf.PdfDocument
import com.example.data.repository.FinanceDashboardReport
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Offline rendering only: the caller supplies a server-authoritative report snapshot.
 * No database access, network access, or financial mutation is performed here.
 */
object FinanceReportExporter {
    fun toPdf(report: FinanceDashboardReport, storeLabel: String): ByteArray {
        val document = PdfDocument()
        val pageWidth = 595
        val pageHeight = 842
        val margin = 42f
        val title = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 20f; isFakeBoldText = true }
        val heading = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 11f; isFakeBoldText = true }
        val body = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 9f }
        val small = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 7.5f }

        val lines = mutableListOf<FinancePdfLine>()
        lines += FinancePdfLine("SYNTHÈSE FINANCIÈRE", isHeading = true)
        val summaryRows = listOf(
            "Encaissements réels" to report.receiptsMga,
            "Dépenses et paiements fournisseurs" to report.operatingOutflowsMga,
            "Mouvements nets d'exploitation" to Math.subtractExact(report.receiptsMga, report.operatingOutflowsMga),
            "Ajustements caisse - Entrées" to report.adjustmentsInMga,
            "Ajustements caisse - Sorties" to report.adjustmentsOutMga,
            "Transferts internes - Entrées" to report.transferInMga,
            "Transferts internes - Sorties" to report.transferOutMga,
            "Créances clients (solde courant)" to report.customerReceivablesMga,
            "Dettes fournisseurs (solde courant)" to report.supplierOutstandingMga,
            "Clôtures non approuvées" to report.pendingDailyClosings.toLong()
        )
        summaryRows.forEach { (label, amount) ->
            lines += FinancePdfLine(label, if (label == "Clôtures non approuvées") amount.toString() else "${formatMga(amount)} MGA")
        }
        lines += FinancePdfLine("DÉPENSES PAR CATÉGORIE", isHeading = true)
        if (report.expenseBreakdown.isEmpty()) {
            lines += FinancePdfLine("Aucune dépense enregistrée sur cette période.")
        } else report.expenseBreakdown.forEach {
            lines += FinancePdfLine("${it.storeId} · ${it.category} · ${it.operationCount} opération(s)", "${formatMga(it.amountMga)} MGA")
        }
        if (report.accountBalances.isNotEmpty()) {
            lines += FinancePdfLine("SOLDES DES COMPTES FINANCIERS", isHeading = true)
            report.accountBalances.forEach {
                lines += FinancePdfLine("${it.storeId} · ${it.accountType} · ${it.accountName} · ${it.status}", "${formatMga(it.balanceMga)} MGA")
            }
        }
        if (report.paymentMethodBreakdown.isNotEmpty()) {
            lines += FinancePdfLine("DÉTAIL DES MODES DE PAIEMENT", isHeading = true)
            report.paymentMethodBreakdown.forEach {
                lines += FinancePdfLine("${it.transactionType} · ${it.direction} · ${it.paymentMethod} / ${it.paymentCategory}",
                    "${formatMga(it.amountMga)} MGA")
            }
        }

        // Paginate every report row; never silently drop rows at the bottom of a page.
        val pages = paginateFinancePdfLines(lines, maxPageHeight = 650f)
        pages.forEachIndexed { pageIndex, pageLines ->
            val info = PdfDocument.PageInfo.Builder(pageWidth, pageHeight, pageIndex + 1).create()
            val page = document.startPage(info)
            val canvas = page.canvas
            var y = 48f
            if (pageIndex == 0) {
                canvas.drawText("FANEVA SYSTEM V2 - RAPPORT CASH FLOW", margin, y, title)
                y += 23f
                canvas.drawText("Magasin : $storeLabel", margin, y, body)
                y += 14f
                canvas.drawText("Période : ${report.fromDate} au ${report.toDate} (Africa/Antananarivo)", margin, y, body)
                y += 25f
            } else {
                canvas.drawText("FANEVA SYSTEM V2 - RAPPORT CASH FLOW (suite)", margin, y, heading)
                y += 25f
            }
            pageLines.forEach { line ->
                if (line.isHeading) {
                    y += 5f
                    canvas.drawText(line.label, margin, y, heading)
                    y += 18f
                } else {
                    canvas.drawText(line.label, margin, y, if (line.label.length > 68) small else body)
                    if (line.value.isNotEmpty()) canvas.drawText(line.value, 410f, y, body)
                    y += 15f
                }
            }
            canvas.drawText("Page ${pageIndex + 1}/${pages.size} · Données serveur · Transferts exclus des recettes d'exploitation.",
                margin, pageHeight - 24f, small)
            document.finishPage(page)
        }
        val output = ByteArrayOutputStream()
        document.writeTo(output)
        document.close()
        return output.toByteArray()
    }

    internal data class FinancePdfLine(
        val label: String,
        val value: String = "",
        val isHeading: Boolean = false
    )

    internal fun paginateFinancePdfLines(
        lines: List<FinancePdfLine>,
        maxPageHeight: Float
    ): List<List<FinancePdfLine>> {
        require(maxPageHeight > 0f) { "MAX_PAGE_HEIGHT_MUST_BE_POSITIVE" }
        if (lines.isEmpty()) return listOf(emptyList())
        val pages = mutableListOf<MutableList<FinancePdfLine>>()
        var current = mutableListOf<FinancePdfLine>()
        var usedHeight = 0f
        lines.forEach { line ->
            val lineHeight = if (line.isHeading) 23f else 15f
            if (current.isNotEmpty() && usedHeight + lineHeight > maxPageHeight) {
                pages += current
                current = mutableListOf()
                usedHeight = 0f
            }
            current += line
            usedHeight += lineHeight
        }
        if (current.isNotEmpty()) pages += current
        return pages
    }

    /** Minimal standards-compliant XLSX package using inline strings (no third-party dependency). */
    fun toXlsx(report: FinanceDashboardReport, storeLabel: String): ByteArray {
        val rows = mutableListOf<List<String>>()
        rows += listOf("FANEVA SYSTEM V2 - RAPPORT CASH FLOW", "", "")
        rows += listOf("Magasin", storeLabel, "")
        rows += listOf("Période", report.fromDate + " au " + report.toDate, "Africa/Antananarivo")
        rows += listOf("Indicateur", "Montant (MGA)", "Nature")
        rows += listOf("Encaissements réels", report.receiptsMga.toString(), "Flux période")
        rows += listOf("Dépenses et paiements fournisseurs", report.operatingOutflowsMga.toString(), "Flux période")
        rows += listOf("Mouvements nets d'exploitation", Math.subtractExact(report.receiptsMga, report.operatingOutflowsMga).toString(), "Flux période")
        rows += listOf("Ajustements caisse - Entrées", report.adjustmentsInMga.toString(), "Flux période")
        rows += listOf("Ajustements caisse - Sorties", report.adjustmentsOutMga.toString(), "Flux période")
        rows += listOf("Transferts internes - Entrées", report.transferInMga.toString(), "Flux période hors exploitation")
        rows += listOf("Transferts internes - Sorties", report.transferOutMga.toString(), "Flux période hors exploitation")
        rows += listOf("Créances clients", report.customerReceivablesMga.toString(), "Solde courant")
        rows += listOf("Dettes fournisseurs", report.supplierOutstandingMga.toString(), "Solde courant")
        rows += listOf("Clôtures non approuvées", report.pendingDailyClosings.toString(), "Nombre")
        rows += listOf("", "", "")
        rows += listOf("Dépenses par catégorie", "Montant (MGA)", "Nombre d'opérations")
        report.expenseBreakdown.forEach { rows += listOf(it.storeId + " - " + it.category, it.amountMga.toString(), it.operationCount.toString()) }
        rows += listOf("", "", "")
        rows += listOf("Soldes des comptes financiers", "Solde (MGA)", "Statut / magasin")
        report.accountBalances.forEach {
            rows += listOf("${it.storeId} - ${it.accountType} - ${it.accountName}", it.balanceMga.toString(), it.status)
        }
        rows += listOf("", "", "")
        rows += listOf("Détail des modes de paiement", "Montant (MGA)", "Nombre d'opérations")
        report.paymentMethodBreakdown.forEach {
            rows += listOf("${it.transactionType} / ${it.direction} / ${it.paymentMethod} / ${it.paymentCategory}",
                it.amountMga.toString(), it.operationCount.toString())
        }

        val sheetRows = rows.mapIndexed { index, cells ->
            val cellsXml = cells.mapIndexed { col, value ->
                val ref = columnName(col + 1) + (index + 1)
                if (col > 0 && value.matches(Regex("-?\\d+"))) {
                    """<c r="$ref"><v>$value</v></c>"""
                } else {
                    val safe = xml(value)
                    """<c r="$ref" t="inlineStr"><is><t xml:space="preserve">$safe</t></is></c>"""
                }
            }.joinToString("")
            """<row r="${index + 1}">$cellsXml</row>"""
        }.joinToString("")
        val sheet = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>$sheetRows</sheetData></worksheet>"""
        val files = linkedMapOf(
            "[Content_Types].xml" to """<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>""",
            "_rels/.rels" to """<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>""",
            "xl/workbook.xml" to """<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rapport Cash Flow" sheetId="1" r:id="rId1"/></sheets></workbook>""",
            "xl/_rels/workbook.xml.rels" to """<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>""",
            "xl/worksheets/sheet1.xml" to sheet
        )
        val output = ByteArrayOutputStream()
        ZipOutputStream(output).use { zip ->
            files.forEach { (name, value) ->
                zip.putNextEntry(ZipEntry(name))
                zip.write(value.toByteArray(StandardCharsets.UTF_8))
                zip.closeEntry()
            }
        }
        return output.toByteArray()
    }

    private fun formatMga(value: Long): String = "%,d".format(java.util.Locale.FRANCE, value)
    private fun columnName(number: Int): String {
        var n = number
        val result = StringBuilder()
        while (n > 0) {
            val rem = (n - 1) % 26
            result.insert(0, ('A'.code + rem).toChar())
            n = (n - 1) / 26
        }
        return result.toString()
    }
    private fun xml(value: String): String = value.replace("&", "&amp;").replace("<", "&lt;")
        .replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&apos;")
}
