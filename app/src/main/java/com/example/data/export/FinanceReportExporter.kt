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
        val pageInfo = PdfDocument.PageInfo.Builder(pageWidth, pageHeight, 1).create()
        val page = document.startPage(pageInfo)
        val canvas = page.canvas
        val title = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 20f; isFakeBoldText = true }
        val heading = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 12f; isFakeBoldText = true }
        val body = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 10f }
        val small = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 8f }
        var y = 54f
        canvas.drawText("FANEVA SYSTEM V2 - RAPPORT CASH FLOW", margin, y, title)
        y += 25f
        canvas.drawText("Magasin : $storeLabel", margin, y, body)
        y += 16f
        canvas.drawText("Période : ${report.fromDate} au ${report.toDate} (Africa/Antananarivo)", margin, y, body)
        y += 28f
        canvas.drawText("SYNTHÈSE FINANCIÈRE", margin, y, heading)
        y += 19f
        val rows = listOf(
            "Encaissements réels" to report.receiptsMga,
            "Dépenses et paiements fournisseurs" to report.operatingOutflowsMga,
            "Mouvements nets d'exploitation" to Math.subtractExact(report.receiptsMga, report.operatingOutflowsMga),
            "Ajustements caisse - Entrées" to report.adjustmentsInMga,
            "Ajustements caisse - Sorties" to report.adjustmentsOutMga,
            "Transferts internes - Entrées" to report.transferInMga,
            "Transferts internes - Sorties" to report.transferOutMga,
            "Créances clients (solde courant)" to report.customerReceivablesMga,
            "Dettes fournisseurs (solde courant)" to report.supplierOutstandingMga,
            "Clôtures non approuvées" to report.pendingDailyClosings.toLong(),
        )
        rows.forEach { (label, amount) ->
            canvas.drawText(label, margin, y, body)
            canvas.drawText(if (label == "Clôtures non approuvées") amount.toString() else "${formatMga(amount)} MGA",
                360f, y, body)
            y += 17f
        }
        y += 14f
        canvas.drawText("DÉPENSES PAR CATÉGORIE", margin, y, heading)
        y += 18f
        if (report.expenseBreakdown.isEmpty()) {
            canvas.drawText("Aucune dépense enregistrée sur cette période.", margin, y, body)
        } else {
            report.expenseBreakdown.forEach { row ->
                if (y > pageHeight - 48f) return@forEach
                canvas.drawText("${row.storeId} · ${row.category} · ${row.operationCount} opération(s)", margin, y, body)
                canvas.drawText("${formatMga(row.amountMga)} MGA", 400f, y, body)
                y += 16f
            }
        }
        if (report.accountBalances.isNotEmpty()) {
            y += 18f
            canvas.drawText("SOLDES DES COMPTES FINANCIERS", margin, y, heading)
            y += 17f
            report.accountBalances.forEach { row ->
                if (y > pageHeight - 48f) return@forEach
                canvas.drawText("${row.storeId} · ${row.accountType} · ${row.accountName} · ${row.status}", margin, y, small)
                canvas.drawText("${formatMga(row.balanceMga)} MGA", 420f, y, small)
                y += 14f
            }
        }
        if (report.paymentMethodBreakdown.isNotEmpty()) {
            y += 18f
            canvas.drawText("DÉTAIL DES MODES DE PAIEMENT", margin, y, heading)
            y += 17f
            report.paymentMethodBreakdown.forEach { row ->
                if (y > pageHeight - 48f) return@forEach
                canvas.drawText("${row.transactionType} · ${row.direction} · ${row.paymentMethod} / ${row.paymentCategory}", margin, y, small)
                canvas.drawText("${formatMga(row.amountMga)} MGA", 420f, y, small)
                y += 14f
            }
        }
        y = pageHeight - 30f
        canvas.drawText("Document généré depuis les données serveur. Ouverture initiale et transferts exclus des recettes.", margin, y, small)
        document.finishPage(page)
        val output = ByteArrayOutputStream()
        document.writeTo(output)
        document.close()
        return output.toByteArray()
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
