import zlib from "node:zlib";

/** 按 zip 格式拼一个只含给定文件的压缩包，不写 CRC（读取时不校验）。 */
export function zip(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    directory.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** 拼一个最小的 docx：只有 word/document.xml，每段一个 w:p。 */
export function docx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((text) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`)
    .join("");
  return zip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types/>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

/** 拼一个一页的 pdf，用标准字体写一行英文（不需要字体文件就能取出文字）。text 里不能有括号和反斜杠。 */
export function pdf(text: string): Buffer {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const TAG_HEADER = "| 客户 | 行业 | 类型 | 模式 | 阶段 | 卡点 | 产品 | 审核 |\n|-|-|-|-|-|-|-|-|\n";

export function tagsFile(...rows: string[]): string {
  return `${TAG_HEADER}${rows.join("\n")}\n`;
}

export function tagRow(customer: string, blockers = "竞品占位", products = "-"): string {
  return `| ${customer} | 制造业 | 大型企业 | 内部办公席位 | 试用验证 | ${blockers} | ${products} | 待审核 |`;
}

const CROSS_SELL_HEADER = "| 客户 | 产品 | 证据强度 | 触发信号 | 在案例里怎么用 | 审核 |\n|-|-|-|-|-|-|\n";

export function crossSellFile(...rows: string[]): string {
  return `${CROSS_SELL_HEADER}${rows.join("\n")}\n`;
}

export function crossSellRow(customer: string, product: string, evidence = "已方案", signal = "-"): string {
  return `| ${customer} | ${product} | ${evidence} | ${signal} | 案例里提到 | 待审核 |`;
}

/** 拼一张合法的案例卡：第一行结论 + 9 节齐全。 */
export function caseCardFile(customer: string, summary = "结论"): string {
  const sections = Array.from({ length: 9 }, (_, i) => `## ${i + 1}. 第${i + 1}节\n\n内容`).join("\n\n");
  return `# ${summary}（案例客户：${customer}）\n\n${sections}\n`;
}
