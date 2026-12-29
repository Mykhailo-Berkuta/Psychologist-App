const path = require("path");
const PDFDocument = require("pdfkit");

const fontDirectory = path.join(
  path.dirname(require.resolve("dejavu-fonts-ttf/package.json")),
  "ttf"
);
const regularFontPath = path.join(fontDirectory, "DejaVuSans.ttf");
const boldFontPath = path.join(fontDirectory, "DejaVuSans-Bold.ttf");

const PAGE_MARGIN = 40;
const BODY_FONT_SIZE = 8;
const CELL_PADDING = 4;

function createReportDocument() {
  const doc = new PDFDocument({
    size: "A4",
    margins: {
      top: PAGE_MARGIN,
      right: PAGE_MARGIN,
      bottom: PAGE_MARGIN,
      left: PAGE_MARGIN,
    },
    bufferPages: true,
  });
  doc.registerFont("DejaVu", regularFontPath);
  doc.registerFont("DejaVu-Bold", boldFontPath);
  doc.font("DejaVu");
  return doc;
}

function formatPdfDate(value) {
  if (!value) return "—";
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return `${match[3]}.${match[2]}.${match[1]}`;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${String(value.getDate()).padStart(2, "0")}.${String(value.getMonth() + 1).padStart(2, "0")}.${value.getFullYear()}`;
  }
  return "—";
}

function formatPdfDateTime(value) {
  if (!value) return "—";
  const match = String(value).match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/
  );
  if (match) {
    return `${match[3]}.${match[2]}.${match[1]} ${match[4]}:${match[5]}`;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${formatPdfDate(value)} ${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
  }
  return "—";
}

function formatPdfMoney(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value ?? "0"));
  if (!match) throw new Error("Некоректна десяткова сума у PDF");
  return match[1] + match[2] + "." + (match[3] || "").padEnd(2,"0");
}

function ensureSpace(doc, minimumHeight) {
  const bottom = doc.page.height - doc.page.margins.bottom;
  if (doc.y + minimumHeight > bottom) {
    doc.addPage();
    doc.font("DejaVu");
    doc.fontSize(BODY_FONT_SIZE);
  }
}

function addReportHeader(doc, title) {
  doc.font("DejaVu-Bold").fontSize(16).text(title, {
    align: "center",
    width: doc.page.width - PAGE_MARGIN * 2,
  });
  doc.moveDown(0.35);
  doc.font("DejaVu").fontSize(9).text(
    `Дата формування: ${formatPdfDateTime(new Date())}`,
    { align: "center" }
  );
  doc.moveDown(1);
}

function addSectionHeading(doc, title) {
  ensureSpace(doc, 54);
  doc.moveDown(0.5);
  doc.font("DejaVu-Bold").fontSize(11).text(title);
  doc.moveDown(0.35);
  doc.font("DejaVu").fontSize(BODY_FONT_SIZE);
}

function addReportText(doc, text) {
  ensureSpace(doc, 32);
  doc.font("DejaVu").fontSize(BODY_FONT_SIZE).text(text, {
    width: doc.page.width - PAGE_MARGIN * 2,
  });
  doc.moveDown(0.4);
}

function measureRowHeight(doc, values, columns, font, fontSize) {
  const contentHeights = values.map((value, index) => {
    const column = columns[index];
    doc.font(font).fontSize(fontSize);
    return doc.heightOfString(String(value == null ? "" : value), {
      width: Math.max(1, column.width - CELL_PADDING * 2),
      lineGap: 1,
    });
  });
  return Math.max(20, ...contentHeights.map((height) => height + CELL_PADDING * 2));
}

function drawTableRow(doc, values, columns, x, y, height, options) {
  const totalWidth = columns.reduce((sum, column) => sum + column.width, 0);
  let cellX = x;

  columns.forEach((column, index) => {
    doc
      .rect(cellX, y, column.width, height)
      .lineWidth(0.5)
      .strokeColor("#8b8b8b")
      .stroke();

    if (options.header) {
      doc
        .rect(cellX, y, column.width, height)
        .fillAndStroke("#e9ecef", "#8b8b8b");
    }

    const font = options.header ? "DejaVu-Bold" : "DejaVu";
    doc.font(font).fontSize(options.fontSize).fillColor("#111111");
    const text = String(values[index] == null ? "" : values[index]);
    const textHeight = doc.heightOfString(text, {
      width: Math.max(1, column.width - CELL_PADDING * 2),
      lineGap: 1,
    });
    const textY = y + Math.max(CELL_PADDING, (height - textHeight) / 2);
    doc.text(text, cellX + CELL_PADDING, textY, {
      width: Math.max(1, column.width - CELL_PADDING * 2),
      lineGap: 1,
      align: column.align || "left",
    });
    cellX += column.width;
  });

  doc.x = x + totalWidth;
  doc.y = y + height;
}

function drawTable(doc, columns, rows, options = {}) {
  const x = options.x == null ? PAGE_MARGIN : options.x;
  const fontSize = options.fontSize || BODY_FONT_SIZE;
  const availableWidth = doc.page.width - x - PAGE_MARGIN;
  const configuredWidth = columns.reduce((sum, column) => sum + column.width, 0);
  if (configuredWidth > availableWidth + 0.5) {
    throw new Error("Ширина колонок PDF-таблиці перевищує ширину сторінки");
  }

  const headerValues = columns.map((column) => column.header);
  const headerHeight = measureRowHeight(
    doc,
    headerValues,
    columns,
    "DejaVu-Bold",
    fontSize
  );
  let y = doc.y;

  function drawHeader() {
    drawTableRow(doc, headerValues, columns, x, y, headerHeight, {
      header: true,
      fontSize,
    });
    y += headerHeight;
  }

  const valuesFor = row => Array.isArray(row) ? row : columns.map(column=>row[column.key]);
  const firstHeight = rows.length ? measureRowHeight(doc,valuesFor(rows[0]),columns,"DejaVu",fontSize):0;
  if (y + headerHeight + firstHeight > doc.page.height - doc.page.margins.bottom) {
    doc.addPage(); y=doc.page.margins.top;
  }
  drawHeader();
  rows.forEach((row) => {
    const values = Array.isArray(row)
      ? row
      : columns.map((column) => row[column.key]);
    const rowHeight = measureRowHeight(
      doc,
      values,
      columns,
      "DejaVu",
      fontSize
    );
    const bottom = doc.page.height - doc.page.margins.bottom;
    if (rowHeight + headerHeight > bottom - doc.page.margins.top) throw new Error("Надто великий рядок PDF");
    if (y + rowHeight > bottom) {
      doc.addPage();
      doc.font("DejaVu");
      doc.fontSize(fontSize);
      y = doc.page.margins.top;
      drawHeader();
    }
    drawTableRow(doc, values, columns, x, y, rowHeight, {
      header: false,
      fontSize,
    });
    y += rowHeight;
  });
  doc.x = x;
  doc.y = y + 4;
}

function finishReport(doc) {
  const pages = doc.bufferedPageRange();
  for (let index = 0; index < pages.count; index += 1) {
    doc.switchToPage(pages.start + index);
    doc.font("DejaVu").fontSize(8).fillColor("#555555");
    const previousBottom=doc.page.margins.bottom;
    doc.page.margins.bottom=0;
    doc.text(`Сторінка ${index + 1} з ${pages.count}`, PAGE_MARGIN, doc.page.height - 28, {
      width: doc.page.width - PAGE_MARGIN * 2,
      align: "center",
      lineBreak: false,
    });
    doc.page.margins.bottom=previousBottom;
  }
  doc.end();
}

function sendPdf(res, doc, filename) {
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", `inline; filename="${filename}"`);
  doc.pipe(res);
  finishReport(doc);
}

module.exports = {
  addReportHeader,
  addReportText,
  addSectionHeading,
  createReportDocument,
  drawTable,
  formatPdfDate,
  formatPdfDateTime,
  formatPdfMoney,
  sendPdf,
};
