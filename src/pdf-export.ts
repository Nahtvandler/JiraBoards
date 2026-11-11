import {
  pdfFilename,
  renderPdfReport,
  type PdfSnapshot,
} from "./pdf-report.tsx";

let disposePrevious: (() => void) | undefined;

/** Print an isolated, immutable report without changing the dashboard layout. */
export async function printPdfReport(snapshot: PdfSnapshot): Promise<void> {
  const html = renderPdfReport(snapshot);
  disposePrevious?.();
  const frame = document.createElement("iframe");
  frame.title = "Отчёт Jira Boards для сохранения в PDF";
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText =
    "position:fixed;left:-10000px;top:0;width:794px;height:1123px;border:0;pointer-events:none";
  const previousTitle = document.title;
  let titleChanged = false;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    frame.remove();
    if (titleChanged && document.title === pdfFilename(snapshot))
      document.title = previousTitle;
    if (disposePrevious === dispose) disposePrevious = undefined;
  };
  disposePrevious = dispose;
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        dispose();
        reject(new Error("Превышено время подготовки отчёта."));
      }, 15000);
      frame.onload = () => {
        clearTimeout(timeout);
        resolve();
      };
      frame.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Не удалось открыть отчёт для печати."));
      };
      frame.srcdoc = html;
      document.body.append(frame);
    });
    const printWindow = frame.contentWindow;
    if (!printWindow) throw new Error("Браузер не открыл окно печати.");
    await printWindow.document.fonts.ready;
    printWindow.document.title = pdfFilename(snapshot);
    document.title = pdfFilename(snapshot);
    titleChanged = true;
    // Browsers lay out srcdoc before printing. Waiting two frames avoids a blank first page.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    printWindow.addEventListener(
      "afterprint",
      () => {
        setTimeout(dispose, 0);
      },
      { once: true },
    );
    printWindow.focus();
    printWindow.print();
    // Some browsers deliver afterprint later; keep the frame until that event or the next export.
  } catch (error) {
    dispose();
    throw error;
  }
}
