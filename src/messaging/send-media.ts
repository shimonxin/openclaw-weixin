import path from "node:path";
import { logger } from "../util/logger.js";
import { getMimeFromFilename } from "../media/mime.js";
import { audioFileToSilk } from "../media/silk-transcode.js";
import { sendFileMessageWeixin, sendImageMessageWeixin, sendVideoMessageWeixin, sendVoiceMessageWeixin } from "./send.js";
import { uploadFileAttachmentToWeixin, uploadFileToWeixin, uploadVideoToWeixin, uploadVoiceToWeixin } from "../cdn/upload.js";
import { tempFileName } from "../util/random.js";
import fs from "node:fs/promises";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/infra-runtime";

const MEDIA_OUTBOUND_TEMP_DIR = path.join(resolvePreferredOpenClawTmpDir(), "weixin/media/outbound-temp");

/**
 * Upload a local file and send it as a weixin message, routing by MIME type:
 *   video/*  → uploadVideoToWeixin        + sendVideoMessageWeixin
 *   image/*  → uploadFileToWeixin         + sendImageMessageWeixin
 *   audio/*  → transcode to SILK          + uploadVoiceToWeixin + sendVoiceMessageWeixin
 *   else     → uploadFileAttachmentToWeixin + sendFileMessageWeixin
 *
 * Used by both the auto-reply deliver path (monitor.ts) and the outbound
 * sendMedia path (channel.ts) so they stay in sync.
 */
export async function sendWeixinMediaFile(params: {
  filePath: string;
  to: string;
  text: string;
  opts: WeixinApiOptions & { contextToken?: string };
  cdnBaseUrl: string;
  /** When true, audio files are sent as voice messages (SILK) instead of file attachments. */
  asVoice?: boolean;
}): Promise<{ messageId: string }> {
  const { filePath, to, text, opts, cdnBaseUrl, asVoice } = params;
  const mime = getMimeFromFilename(filePath);
  const uploadOpts: WeixinApiOptions = { baseUrl: opts.baseUrl, token: opts.token };

  if (mime.startsWith("video/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading video filePath=${filePath} to=${to}`);
    const uploaded = await uploadVideoToWeixin({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: video upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendVideoMessageWeixin({ to, text, uploaded, opts });
  }

  if (mime.startsWith("image/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading image filePath=${filePath} to=${to}`);
    const uploaded = await uploadFileToWeixin({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: image upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendImageMessageWeixin({ to, text, uploaded, opts });
  }

  // Audio: attempt to send as voice message when asVoice is true (or by default for audio/*)
  if (mime.startsWith("audio/") && asVoice !== false) {
    logger.info(`[weixin] sendWeixinMediaFile: converting audio to SILK voice filePath=${filePath} to=${to}`);
    const silkResult = await audioFileToSilk(filePath);
    if (silkResult) {
      // Write SILK to temp file for upload
      const silkPath = path.join(MEDIA_OUTBOUND_TEMP_DIR, tempFileName("voice", ".silk"));
      await fs.mkdir(MEDIA_OUTBOUND_TEMP_DIR, { recursive: true });
      await fs.writeFile(silkPath, silkResult.silkBuf);

      try {
        const uploaded = await uploadVoiceToWeixin({
          filePath: silkPath,
          toUserId: to,
          opts: uploadOpts,
          cdnBaseUrl,
        });
        logger.info(
          `[weixin] sendWeixinMediaFile: voice upload done filekey=${uploaded.filekey} size=${uploaded.fileSize} duration=${silkResult.durationMs}ms`,
        );
        return sendVoiceMessageWeixin({ to, text, uploaded, durationMs: silkResult.durationMs, opts });
      } finally {
        await fs.unlink(silkPath).catch(() => {});
      }
    }
    logger.warn(`[weixin] sendWeixinMediaFile: SILK conversion failed, falling back to file attachment`);
  }

  // File attachment: pdf, doc, zip, etc.
  const fileName = path.basename(filePath);
  logger.info(
    `[weixin] sendWeixinMediaFile: uploading file attachment filePath=${filePath} name=${fileName} to=${to}`,
  );
  const uploaded = await uploadFileAttachmentToWeixin({
    filePath,
    fileName,
    toUserId: to,
    opts: uploadOpts,
    cdnBaseUrl,
  });
  logger.info(
    `[weixin] sendWeixinMediaFile: file upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
  );
  return sendFileMessageWeixin({ to, text, fileName, uploaded, opts });
}
