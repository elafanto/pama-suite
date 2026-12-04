import { jsPDF } from 'jspdf'

export function downloadReceiptPdf(input: {
  firmName: string
  voucherNo: string
  date: string
  partyName: string
  billNo: string
  amount: number
  account: string
  utr?: string
}) {
  const pdf = new jsPDF({ unit: 'mm', format: [148, 90] })
  const money = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  pdf.setFont('helvetica', 'bold')
  pdf.setFontSize(14)
  pdf.text(input.firmName || 'Receipt', 8, 12)
  pdf.setFontSize(11)
  pdf.text('RECEIPT', 140, 12, { align: 'right' })
  pdf.setFont('helvetica', 'normal')
  pdf.setFontSize(10)
  const lines = [
    `Receipt no: ${input.voucherNo || '—'}`,
    `Date: ${input.date}`,
    `Received from: ${input.partyName}`,
    `Against bill: ${input.billNo}`,
    `Mode: ${input.account}`,
    input.utr ? `UTR: ${input.utr}` : '',
    `Amount: ₹${money(input.amount)}`,
  ].filter(Boolean)
  lines.forEach((line, i) => pdf.text(line, 8, 24 + i * 7))
  pdf.save(`Receipt_${input.voucherNo || input.billNo}.pdf`)
}
