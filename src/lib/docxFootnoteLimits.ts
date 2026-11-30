// Shared by the file picker and the archive reader; byte limit is binary MB.
export const DOCX_MAX_FILE_MB = 50;
export const DOCX_MAX_FILE_BYTES = DOCX_MAX_FILE_MB * 1024 * 1024;

export const DOCX_IOS_FILE_MB = 20;
type FileLimitDevice = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;
export function docxUploadLimit(device?: FileLimitDevice) {
  // iPadOS can identify itself as a desktop Mac. Mac desktop Safari has no
  // multi-touch screen; an iPad reporting MacIntel still does.
  const ios = !!device && (/iPhone|iPad|iPod/i.test(device.userAgent)
    || (/^Mac/i.test(device.platform) && device.maxTouchPoints > 1));
  const mb = ios ? DOCX_IOS_FILE_MB : DOCX_MAX_FILE_MB;
  return { mb, bytes: mb * 1024 * 1024 };
}
