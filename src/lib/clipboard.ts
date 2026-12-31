/**
 * Clipboard utility with fallbacks for restricted environments (Word Online iframe).
 */

/** True only after a clipboard API resolves or the legacy copy command succeeds. */
export async function copyRichText(html: string, plain: string): Promise<boolean> {
  try {
    const htmlBlob = new Blob([html], { type: "text/html" });
    const textBlob = new Blob([plain], { type: "text/plain" });
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": htmlBlob, "text/plain": textBlob }),
    ]);
    return true;
  } catch {
    return writePlainText(plain);
  }
}

/** Copy plain text to clipboard with fallbacks. */
export async function copyPlainText(text: string): Promise<void> {
  await writePlainText(text);
}

async function writePlainText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fall through to legacy hosts that do not expose the Clipboard API.
  }

  const ta = document.createElement("textarea");
  const previous = document.activeElement;
  try {
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    ta.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}
