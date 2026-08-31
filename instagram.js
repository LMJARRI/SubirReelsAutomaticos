import fs from 'fs';
import path from 'path';
import ffmpeg from 'fluent-ffmpeg';

export async function extractThumbnail(videoPath) {
  const thumbPath = videoPath.replace(path.extname(videoPath), '_thumb.jpg');
  return new Promise((resolve) => {
    ffmpeg(videoPath)
      .screenshots({
        timestamps: ['00:00:00.500'],
        filename: path.basename(thumbPath),
        folder: path.dirname(thumbPath),
        size: '1080x1920'
      })
      .on('end', () => resolve(thumbPath))
      .on('error', () => resolve(null)); // Si falla ffmpeg, continúa sin thumb
  });
}

export async function publishReelDirect(igClient, localFilePath, caption, isTrial = false, gradMode = 'manual') {
  const videoBuffer = fs.readFileSync(localFilePath);
  const thumbPath = await extractThumbnail(localFilePath);

  let extraData = {};
  if (isTrial) {
    const strategy = gradMode === 'manual' ? 'manual' : 'ss_performance';
    extraData = {
      is_trial_reel: '1',
      trial_params: JSON.stringify({ graduation_strategy: strategy }),
      clips_share_preview_to_feed: '0',
    };
  }

  const uploadOptions = {
    video: videoBuffer,
    caption: caption,
  };

  if (thumbPath && fs.existsSync(thumbPath)) {
    uploadOptions.coverImage = fs.readFileSync(thumbPath);
  }

  if (Object.keys(extraData).length > 0) {
    uploadOptions.extra = extraData;
  }

  const publishResult = await igClient.publish.video(uploadOptions);

  // Limpiar thumbnail temporal
  if (thumbPath && fs.existsSync(thumbPath)) {
    try { fs.unlinkSync(thumbPath); } catch (e) {}
  }

  return publishResult;
}