"use strict";

const path = require("node:path");
const PDFDocument = require("pdfkit");

const fontDirectory = path.join(path.dirname(require.resolve("dejavu-fonts-ttf/package.json")), "ttf");
const regularFontPath = path.join(fontDirectory, "DejaVuSans.ttf");
const boldFontPath = path.join(fontDirectory, "DejaVuSans-Bold.ttf");

const PAGE_MARGIN = 40;
const BOTTOM_MARGIN = 54; // Reserve space for the print footer.
const BODY_FONT_SIZE = 9;
const CELL_PADDING_X = 5;
const CELL_PADDING_Y = 5;
const EPSILON = 0.1;
const REPORT = Symbol("reportLayout");
const colors = Object.freeze({
  text: "#26362E", muted: "#52645B", accent: "#326B56", rule: "#CBD9D0",
  pale: "#EAF1EC", stripe: "#F6F8F6", paper: "#FFFFFF",
  warning: "#85510F", danger: "#9B3939",
});

function createReportDocument() {
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: PAGE_MARGIN, right: PAGE_MARGIN, bottom: BOTTOM_MARGIN, left: PAGE_MARGIN },
    bufferPages: true,
  });
  doc.registerFont("DejaVu", regularFontPath);
  doc.registerFont("DejaVu-Bold", boldFontPath);
  doc.font("DejaVu").fontSize(BODY_FONT_SIZE).fillColor(colors.text);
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
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (match) return `${match[3]}.${match[2]}.${match[1]} ${match[4]}:${match[5]}`;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${formatPdfDate(value)} ${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
  }
  return "—";
}

function formatPdfMoney(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value ?? "0"));
  if (!match) throw new Error("Некоректна десяткова сума у PDF");
  return match[1] + match[2] + "." + (match[3] || "").padEnd(2, "0");
}

const contentWidth = doc => doc.page.width - PAGE_MARGIN * 2;
const bottom = doc => doc.page.height - doc.page.margins.bottom;
const string = value => String(value == null ? "" : value);
const fontName = bold => bold ? "DejaVu-Bold" : "DejaVu";

function applyTextStyle(doc, style = {}) {
  doc.font(fontName(style.bold)).fontSize(style.size || BODY_FONT_SIZE).fillColor(style.color || colors.text);
}
function textOptions(width, style = {}) {
  return { width: Math.max(1,width), align: style.align || "left", lineGap: style.lineGap ?? 1 };
}
function measure(doc, text, width, style = {}) {
  applyTextStyle(doc, style);
  if (string(text) === "") return 0;
  return doc.heightOfString(string(text), textOptions(width, style));
}
function textAt(doc, text, x, y, width, style = {}) {
  const h = measure(doc, text, width, style);
  if (h) doc.text(string(text), x, y, textOptions(width, style));
  return y + h;
}
function setCursor(doc, y) {
  doc.x = PAGE_MARGIN;
  doc.y = y;
  applyTextStyle(doc);
}
function rule(doc, x, y, width, color = colors.rule, weight = 0.55) {
  doc.save().lineWidth(weight).strokeColor(color).moveTo(x,y).lineTo(x+width,y).stroke().restore();
}

function pageStart(doc, continuation, paint=true) {
  const report = doc[REPORT];
  if (!continuation || !report) return PAGE_MARGIN;
  const x = PAGE_MARGIN, w = contentWidth(doc);
  // Keep the report context on each print page, without adding a full cover again.
  const label = {size:9, bold:true, color:colors.accent};
  const date = {size:8, color:colors.muted, align:"right"};
  const rightWidth = 155;
  let y = PAGE_MARGIN;
  const h = Math.max(measure(doc,report.title,w-rightWidth-12,label),measure(doc,report.generated,rightWidth,date));
  if(paint){
    textAt(doc,report.title,x,y,w-rightWidth-12,label);
    textAt(doc,report.generated,x+w-rightWidth,y,rightWidth,date);
  }
  y += h;
  if (report.context) {
    y += 3;
    const contextStyle={size:8.5,color:colors.muted};
    y = paint?textAt(doc,report.context,x,y,w,contextStyle):y+measure(doc,report.context,w,contextStyle);
  }
  y += 6;
  if(paint)rule(doc,x,y,w);
  return y+11;
}
function newPage(doc) {
  doc.addPage();
  setCursor(doc,pageStart(doc,true));
}
function ensureSpace(doc, minimumHeight) {
  if (doc.y + minimumHeight > bottom(doc)-EPSILON) newPage(doc);
  if (doc.y + minimumHeight > bottom(doc)-EPSILON) throw new Error("Блок PDF не поміщається на сторінці");
}

function addReportHeader(doc, title, {subtitle = "", context = ""} = {}) {
  const x = PAGE_MARGIN, w = contentWidth(doc), generated = "Сформовано: "+formatPdfDateTime(new Date());
  doc[REPORT] = {title,generated,context:context||subtitle};
  doc.info.Title = title;
  doc.info.Author = "Приватний психолог";
  const brand = {size:9,bold:true,color:colors.accent};
  const date = {size:8.5,color:colors.muted,align:"right"};
  let y = doc.y;
  const h = Math.max(measure(doc,"ПРИВАТНИЙ ПСИХОЛОГ",w-182,brand),measure(doc,generated,170,date));
  textAt(doc,"ПРИВАТНИЙ ПСИХОЛОГ",x,y,w-182,brand);
  textAt(doc,generated,x+w-170,y,170,date);
  y += h + 9;
  // A strong but restrained title, matching the light app palette.
  y = textAt(doc,title,x,y,w,{size:22,bold:true});
  if (subtitle) y = textAt(doc,subtitle,x,y+4,w,{size:10,color:colors.muted});
  y += 9;
  rule(doc,x,y,w,colors.accent,1.1);
  setCursor(doc,y+12);
}

function sectionHeight(doc,title,width=contentWidth(doc)) {
  return measure(doc,title,width,{size:12,bold:true}) + 6;
}
function drawSection(doc,title,x=PAGE_MARGIN,width=contentWidth(doc)) {
  const y = textAt(doc,title,x,doc.y,width,{size:12,bold:true});
  setCursor(doc,y+6);
}

function addSectionHeading(doc, title, {followingHeight = 24} = {}) {
  ensureSpace(doc,sectionHeight(doc,title)+followingHeight);
  drawSection(doc,title);
}
function addReportText(doc,text,{title="",style={},after=9}={}) {
  const w = contentWidth(doc);
  const height = measure(doc,text,w,style);
  ensureSpace(doc,(title?sectionHeight(doc,title):0)+height+after);
  if (title) drawSection(doc,title);
  setCursor(doc,textAt(doc,text,PAGE_MARGIN,doc.y,w,style)+after);
}

function addIdentity(doc, name, status) {
  const x = PAGE_MARGIN, w = contentWidth(doc), valueWidth = w-10;
  const label = {size:8.5,color:colors.muted};
  const value = {size:16,bold:true};
  const state = {size:10,bold:true,color:status==="Активний"?colors.accent:colors.muted};
  const blockHeight = measure(doc,"ПІБ",valueWidth,label)+3+measure(doc,name||"—",valueWidth,value)+5+
    measure(doc,"Статус: "+(status||"—"),valueWidth,state);
  ensureSpace(doc,blockHeight+10);
  let y=textAt(doc,"ПІБ",x,doc.y,valueWidth,label)+3;
  y=textAt(doc,name||"—",x,y,valueWidth,value)+5;
  y=textAt(doc,"Статус: "+(status||"—"),x,y,valueWidth,state);
  setCursor(doc,y+13);
}

/**
 * Compact definition-list rows. Equal row heights are based on the longest value,
 * so contact data and long names remain readable without clipping or truncating.
 */
function drawFacts(doc, facts, {columns=2, title="", gap=8, valueSize=10, boldValues=true}={}) {
  if (!facts.length) return;
  const x=PAGE_MARGIN, w=contentWidth(doc), gutter=15, cell=(w-gutter*(columns-1))/columns;
  const labelStyle={size:8.2,color:colors.muted}, valueStyle={size:valueSize,bold:boldValues};
  const getHeight=fact=>measure(doc,fact.label,cell,labelStyle)+3+
    measure(doc,fact.value??"—",cell,valueStyle);
  const groups=[];
  for(let i=0;i<facts.length;i+=columns)groups.push(facts.slice(i,i+columns));
  for (const [i,row] of groups.entries()) {
    const rowHeight=Math.max(...row.map(getHeight));
    ensureSpace(doc,rowHeight+gap+(i===0&&title?sectionHeight(doc,title):0));
    if(i===0&&title) drawSection(doc,title);
    const y=doc.y;
    row.forEach((fact,j)=>{
      const left=x+j*(cell+gutter);
      const labelEnd=textAt(doc,fact.label,left,y,cell,labelStyle);
      textAt(doc,fact.value??"—",left,labelEnd+3,cell,valueStyle);
    });
    setCursor(doc,y+rowHeight+gap);
  }
  setCursor(doc,doc.y+2);
}

/** A single, low-ink summary band with three equally sized metric cells. */
function drawMetrics(doc, metrics, {title=""}={}) {
  if (!metrics.length) return;
  const x=PAGE_MARGIN, w=contentWidth(doc), cell=w/metrics.length, pad=10;
  const inner=cell-pad*2;
  const labelStyle={size:8.6,color:colors.muted,bold:true};
  const prepared=metrics.map((metric,index)=>{
    const value=string(metric.value);
    const valueStyle={size:17,bold:true,color:metric.color||(!index?colors.accent:colors.text)};
    // Keep digits together for typical and very large exact decimal totals.
    applyTextStyle(doc,valueStyle);
    while(valueStyle.size>11 && doc.widthOfString(value)>inner) {
      valueStyle.size-=0.5;
      applyTextStyle(doc,valueStyle);
    }
    return {metric,valueStyle,labelHeight:measure(doc,metric.label,inner,labelStyle),valueHeight:measure(doc,value,inner,valueStyle)};
  });
  const labelHeight=Math.max(...prepared.map(p=>p.labelHeight));
  const valueHeight=Math.max(...prepared.map(p=>p.valueHeight));
  const h=pad+labelHeight+5+valueHeight+pad;
  ensureSpace(doc,h+11+(title?sectionHeight(doc,title):0));
  if(title)drawSection(doc,title);
  const y=doc.y;
  doc.save().rect(x,y,w,h).fill(colors.stripe).restore();
  rule(doc,x,y,w,colors.rule);
  rule(doc,x,y+h,w,colors.rule);
  prepared.forEach(({metric,valueStyle},i)=>{
    const left=x+i*cell;
    if(i) doc.save().lineWidth(0.55).strokeColor(colors.rule).moveTo(left,y+8).lineTo(left,y+h-8).stroke().restore();
    textAt(doc,metric.label,left+pad,y+pad,inner,labelStyle);
    textAt(doc,metric.value,left+pad,y+pad+labelHeight+5,inner,valueStyle);
  });
  setCursor(doc,y+h+11);
}

function drawEmptyState(doc,title,message) {
  const x=PAGE_MARGIN,w=contentWidth(doc),style={size:9.5,color:colors.muted};
  const h=measure(doc,message,w-24,style)+20;
  ensureSpace(doc,h+12+sectionHeight(doc,title));
  drawSection(doc,title);
  const y=doc.y;
  doc.save().rect(x,y,w,h).fill(colors.stripe).restore();
  rule(doc,x,y,w);
  textAt(doc,message,x+12,y+10,w-24,style);
  setCursor(doc,y+h+12);
}

// A cell can be a string or short styled lines, preserving complete information
// while making related details (such as payment date / receipt) easy to scan.
function cellParts(value,column,fontSize,{header=false,total=false,compact=false}={}) {
  const style={size:fontSize,bold:header||total,color:header?colors.muted:colors.text,align:column.align||"left",lineGap:compact?0.5:1};
  if(header||!value||!Array.isArray(value.parts))return [{text:string(value),style}];
  return value.parts.map(part=>({text:string(part.text),style:{...style,...part.style,align:column.align||"left"},gap:part.gap??(compact?1:2)}));
}
function rowLayout(doc,values,columns,fontSize,{header=false,total=false,compact=false}={}) {
  const paddingY=compact?3.5:CELL_PADDING_Y;
  const cells=columns.map((column,i)=>{
    const width=Math.max(1,column.width-CELL_PADDING_X*2);
    const parts=cellParts(values[i],column,fontSize,{header,total,compact}).map(p=>({...p,height:measure(doc,p.text,width,p.style)})).filter(p=>p.height>0);
    const h=parts.reduce((sum,p,j)=>sum+p.height+(j?p.gap??2:0),0);
    return {column,parts,height:h,width};
  });
  return {cells,paddingY,height:Math.max(compact?21:25,...cells.map(c=>c.height+paddingY*2))};
}
function drawTableRow(doc,layout,x,y,totalWidth,{header=false,total=false,index=0}={}) {
  if (header||total||index%2) {
    doc.save().rect(x,y,totalWidth,layout.height).fill(total||header?colors.pale:colors.stripe).restore();
  }
  if (header||total) rule(doc,x,y,totalWidth,header?colors.rule:colors.accent,total?0.8:0.55);
  let cellX=x;
  for(const cell of layout.cells){
    let textY=y+layout.paddingY; // top-align related information, not a floating middle baseline
    for(const [j,part] of cell.parts.entries()){
      if(j)textY+=part.gap??2;
      textAt(doc,part.text,cellX+CELL_PADDING_X,textY,cell.width,part.style);
      textY+=part.height;
    }
    cellX+=cell.column.width;
  }
  rule(doc,x,y+layout.height,totalWidth,colors.rule,0.5);
  setCursor(doc,y+layout.height);
}

function tableLayouts(doc,columns,rows,{fontSize=BODY_FONT_SIZE,headerFontSize=8.5,totalRow=null,compact=false}={}) {
  const valuesFor=row=>Array.isArray(row)?row:columns.map(column=>row[column.key]);
  const header=rowLayout(doc,columns.map(c=>c.header),columns,headerFontSize,{header:true,compact});
  const layouts=rows.map((row,index)=>rowLayout(doc,valuesFor(row),columns,fontSize,{total:index===totalRow,compact}));
  return {header,layouts};
}
function tableHeight(doc,columns,rows,options={}) {
  const {header,layouts}=tableLayouts(doc,columns,rows,options);
  const width=columns.reduce((sum,c)=>sum+c.width,0);
  return (options.title?sectionHeight(doc,options.title,width):0)+header.height+layouts.reduce((sum,row)=>sum+row.height,0);
}
// Keep related short tables (method + short-period breakdown) together if
// they fit one page. Prevent a page containing only a single detached total.
function keepTableGroup(doc,columns,tables) {
  const height=tables.reduce((sum,t,i)=>sum+tableHeight(doc,columns,t.rows,t.options)+(i===tables.length-1?0:t.options.after??13),0);
  if(height<=bottom(doc)-pageStart(doc,true,false)-EPSILON)ensureSpace(doc,height);
}
function drawTable(doc,columns,rows,{x=PAGE_MARGIN,fontSize=BODY_FONT_SIZE,headerFontSize=8.5,title="",totalRow=null,compact=false,keepTogether=false,after=13}={}) {
  const width=columns.reduce((sum,c)=>sum+c.width,0);
  if(width>doc.page.width-x-PAGE_MARGIN+0.5) throw new Error("Ширина колонок PDF-таблиці перевищує ширину сторінки");
  const {header,layouts}=tableLayouts(doc,columns,rows,{fontSize,headerFontSize,totalRow,compact});
  const continuationTitle=title?title+" (продовження)":"";
  const continuationRowsHeight=bottom(doc)-pageStart(doc,true,false)-header.height-(continuationTitle?sectionHeight(doc,continuationTitle,width):0)-EPSILON;
  function minimumFirst(i) {
    const h=layouts[i]?.height||0;
    // Do not strand one final row or the total by itself if both rows can
    // share the next page. Keep very tall rows separately instead.
    const pair=(i===layouts.length-2||totalRow===i+1)?h+(layouts[i+1]?.height||0):h;
    return pair<=continuationRowsHeight?pair:h;
  }
  // Heading, header and at least one body row must share a page.
  const heading=title?sectionHeight(doc,title,width):0;
  const fullHeight=heading+header.height+layouts.reduce((sum,row)=>sum+row.height,0);
  // Short summaries stay whole. A tall table still uses repeated headers and
  // normal page breaks; reserve room for the compact continuation header.
  const firstBlock=keepTogether&&fullHeight<=bottom(doc)-pageStart(doc,true,false)-EPSILON?fullHeight:heading+header.height+minimumFirst(0);
  ensureSpace(doc,firstBlock);
  if(title)drawSection(doc,title,x,width);
  drawTableRow(doc,header,x,doc.y,width,{header:true});
  for(const [i,layout] of layouts.entries()){
    if(doc.y+minimumFirst(i)>bottom(doc)-EPSILON){
      newPage(doc);
      const continued=continuationTitle;
      const needed=(continued?sectionHeight(doc,continued,width):0)+header.height+minimumFirst(i);
      if(doc.y+needed>bottom(doc)-EPSILON)throw new Error("Надто великий рядок PDF");
      if(continued)drawSection(doc,continued,x,width);
      drawTableRow(doc,header,x,doc.y,width,{header:true});
    }
    drawTableRow(doc,layout,x,doc.y,width,{index:i,total:i===totalRow});
  }
  setCursor(doc,doc.y+after);
}

function finishReport(doc) {
  const pages=doc.bufferedPageRange();
  for(let index=0;index<pages.count;index++){
    doc.switchToPage(pages.start+index);
    const x=PAGE_MARGIN,w=contentWidth(doc), y=doc.page.height-43;
    rule(doc,x,y,w);
    const previousBottom=doc.page.margins.bottom;
    // Explicit, measured single-line footer; restoring the margin prevents an
    // accidental phantom page when PDFKit's text flow reaches the bottom.
    doc.page.margins.bottom=0;
    doc.font("DejaVu").fontSize(8).fillColor(colors.muted);
    doc.text("Приватний психолог  ·  Конфіденційна інформація",x,y+8,{width:w-125,lineBreak:false});
    doc.text(`Сторінка ${index+1} з ${pages.count}`,x+w-125,y+8,{width:125,align:"right",lineBreak:false});
    doc.page.margins.bottom=previousBottom;
  }
  doc.end();
}

function sendPdf(res,doc,filename) {
  res.set("Cache-Control","no-store");
  res.set("Content-Type","application/pdf");
  res.set("Content-Disposition",`inline; filename="${filename}"`);
  doc.pipe(res);
  finishReport(doc);
}

module.exports={
  colors,addReportHeader,addReportText,addSectionHeading,addIdentity,drawFacts,drawMetrics,drawEmptyState,keepTableGroup,
  createReportDocument,drawTable,formatPdfDate,formatPdfDateTime,formatPdfMoney,sendPdf,
};
