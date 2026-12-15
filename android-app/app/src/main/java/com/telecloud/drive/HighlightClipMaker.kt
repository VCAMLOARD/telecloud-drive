package com.telecloud.drive

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.Surface
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

object HighlightClipMaker {
    private const val WIDTH = 1280
    private const val HEIGHT = 720
    private const val FPS = 24
    private const val BITRATE = 2_800_000

    fun buildAndSaveHighlightClip(
        context: Context,
        api: ApiClient,
        entries: List<DriveEntry>,
        clipTitle: String,
        photoSeconds: Float,
        videoMaxSeconds: Float,
        uploadToDrivePath: String?,
        encryptUpload: Boolean,
        saveToPhoneMovies: Boolean,
        onProgress: (String) -> Unit
    ): String {
        val mediaItems = entries.filter {
            !it.isDir && (it.ext in SyncRule.IMAGE_EXTS || it.ext in SyncRule.VIDEO_EXTS)
        }.take(16)
        require(mediaItems.isNotEmpty()) { "Select at least 1 photo or video" }

        val workDir = File(context.cacheDir, "clip_work_${System.currentTimeMillis()}")
        workDir.mkdirs()
        val outMp4 = File(workDir, "highlight.mp4")

        try {
            val localFiles = mutableListOf<Pair<DriveEntry, File>>()
            mediaItems.forEachIndexed { idx, entry ->
                onProgress("Downloading ${idx + 1}/${mediaItems.size}: ${entry.name}")
                val signed = api.signUrls(entry.path)
                val safeName = "src_${idx}_${entry.name.replace(Regex("[^a-zA-Z0-9._-]"), "_")}"
                val dst = File(workDir, safeName)
                FileOutputStream(dst).use { fos ->
                    api.downloadUrlToStream(signed.streamUrl, fos)
                }
                if (dst.length() > 0L) localFiles.add(entry to dst)
            }
            require(localFiles.isNotEmpty()) { "Could not download media files" }

            onProgress("Rendering highlight clip (${localFiles.size} items)...")
            encodeClipsToMp4(localFiles, outMp4, clipTitle, photoSeconds, videoMaxSeconds, onProgress)

            val notes = mutableListOf<String>()
            if (!uploadToDrivePath.isNullOrBlank()) {
                onProgress("Uploading clip to TeleCloud Drive...")
                FileInputStream(outMp4).use { fis ->
                    api.uploadChunked(
                        targetPath = uploadToDrivePath,
                        size = outMp4.length(),
                        mtime = System.currentTimeMillis(),
                        mime = "video/mp4",
                        input = fis,
                        encrypt = if (encryptUpload) true else null
                    )
                }
                notes.add("Uploaded to $uploadToDrivePath")
            }

            if (saveToPhoneMovies) {
                onProgress("Saving copy to Movies/TeleCloud_Clips...")
                val fileName = (clipTitle.replace(Regex("[^a-zA-Z0-9_-]"), "_").ifBlank { "TeleCloud_Reel" }) + ".mp4"
                saveMp4ToMovies(context, outMp4, fileName)
                notes.add("Saved to Movies/TeleCloud_Clips/$fileName")
            }
            return notes.joinToString(" • ").ifBlank { "Highlight clip created" }
        } finally {
            workDir.deleteRecursively()
        }
    }

    private fun saveMp4ToMovies(context: Context, src: File, fileName: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val cv = ContentValues().apply {
                put(MediaStore.Video.Media.DISPLAY_NAME, fileName)
                put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
                put(MediaStore.Video.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MOVIES}/TeleCloud_Clips")
            }
            val uri = context.contentResolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, cv)
                ?: throw IllegalStateException("Cannot create video file in Movies")
            context.contentResolver.openOutputStream(uri)?.use { out ->
                FileInputStream(src).use { it.copyTo(out) }
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES), "TeleCloud_Clips")
            dir.mkdirs()
            FileInputStream(src).use { inp ->
                FileOutputStream(File(dir, fileName)).use { inp.copyTo(it) }
            }
        }
    }

    private fun decodeSampledBitmap(file: File): Bitmap? {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, opts)
        var sample = 1
        while (opts.outWidth / sample > WIDTH * 2 || opts.outHeight / sample > HEIGHT * 2) sample *= 2
        return BitmapFactory.decodeFile(file.absolutePath, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    private fun drawCenteredFrame(canvas: Canvas, bmp: Bitmap, zoom: Float, titleOverlay: String?) {
        canvas.drawColor(Color.BLACK)
        val bw = bmp.width.toFloat().coerceAtLeast(1f)
        val bh = bmp.height.toFloat().coerceAtLeast(1f)
        val baseScale = minOf(WIDTH.toFloat() / bw, HEIGHT.toFloat() / bh)
        val scale = baseScale * zoom
        val m = Matrix().apply {
            postTranslate(-bw / 2f, -bh / 2f)
            postScale(scale, scale)
            postTranslate(WIDTH / 2f, HEIGHT / 2f)
        }
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        canvas.drawBitmap(bmp, m, paint)

        if (!titleOverlay.isNullOrBlank()) {
            val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(165, 11, 17, 32) }
            val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = 38f
                textAlign = Paint.Align.CENTER
                isFakeBoldText = true
            }
            canvas.drawRoundRect(160f, HEIGHT - 110f, WIDTH - 160f, HEIGHT - 40f, 22f, 22f, bgPaint)
            canvas.drawText(titleOverlay.take(40), WIDTH / 2f, HEIGHT - 62f, textPaint)
        }
    }

    private fun encodeClipsToMp4(
        items: List<Pair<DriveEntry, File>>,
        outFile: File,
        clipTitle: String,
        photoSeconds: Float,
        videoMaxSeconds: Float,
        onProgress: (String) -> Unit
    ) {
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, WIDTH, HEIGHT).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, BITRATE)
            setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        }

        val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface: Surface = codec.createInputSurface()
        codec.start()

        val muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        val bufInfo = MediaCodec.BufferInfo()
        var trackIndex = -1
        var muxerStarted = false
        var outFrameIndex = 0L
        val frameDurationUs = 1_000_000L / FPS

        fun drainEncoder(endOfStream: Boolean) {
            if (endOfStream) codec.signalEndOfInputStream()
            val timeoutUs = if (endOfStream) 10_000L else 2_000L
            while (true) {
                val outIdx = codec.dequeueOutputBuffer(bufInfo, timeoutUs)
                if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                    if (!endOfStream) break
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (!muxerStarted) {
                        trackIndex = muxer.addTrack(codec.outputFormat)
                        muxer.start()
                        muxerStarted = true
                    }
                } else if (outIdx >= 0) {
                    val encoded = codec.getOutputBuffer(outIdx)
                    if (encoded != null && (bufInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 && bufInfo.size > 0 && muxerStarted) {
                        bufInfo.presentationTimeUs = outFrameIndex * frameDurationUs
                        outFrameIndex++
                        encoded.position(bufInfo.offset)
                        encoded.limit(bufInfo.offset + bufInfo.size)
                        muxer.writeSampleData(trackIndex, encoded, bufInfo)
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                    if ((bufInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break
                }
            }
        }

        fun postCanvasFrame(bmp: Bitmap, zoom: Float, title: String?) {
            val canvas = surface.lockCanvas(null)
            try {
                drawCenteredFrame(canvas, bmp, zoom, title)
            } finally {
                surface.unlockCanvasAndPost(canvas)
            }
            drainEncoder(false)
        }

        try {
            val photoFrames = (photoSeconds.coerceIn(1.5f, 6f) * FPS).toInt()
            val videoFrames = (videoMaxSeconds.coerceIn(2f, 10f) * FPS).toInt()

            items.forEachIndexed { idx, (entry, file) ->
                val banner = if (idx == 0 && clipTitle.isNotBlank()) clipTitle else null
                onProgress("Encoding item ${idx + 1}/${items.size}: ${entry.name}")
                if (entry.ext in SyncRule.IMAGE_EXTS) {
                    val bmp = decodeSampledBitmap(file)
                    if (bmp != null) {
                        try {
                            for (f in 0 until photoFrames) {
                                val t = f.toFloat() / photoFrames.coerceAtLeast(1)
                                val zoom = 1.0f + 0.10f * t
                                postCanvasFrame(bmp, zoom, if (f < FPS * 2) banner else null)
                            }
                        } finally {
                            bmp.recycle()
                        }
                    }
                } else {
                    val mmr = MediaMetadataRetriever()
                    try {
                        mmr.setDataSource(file.absolutePath)
                        val durMs = (mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 4000L)
                            .coerceAtLeast(500L)
                        val maxMs = minOf(durMs, (videoMaxSeconds * 1000f).toLong())
                        val stepFrames = 2 // 12 source samples/sec -> 24fps crisp reel
                        var lastBmp: Bitmap? = null
                        for (f in 0 until videoFrames) {
                            val timeMs = ((f.toLong() * maxMs) / videoFrames.coerceAtLeast(1)).coerceAtMost(maxMs)
                            if (f % stepFrames == 0 || lastBmp == null) {
                                val nextBmp = mmr.getFrameAtTime(timeMs * 1000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                                    ?: mmr.getFrameAtTime(timeMs * 1000L)
                                if (nextBmp != null) {
                                    lastBmp?.recycle()
                                    lastBmp = nextBmp
                                }
                            }
                            lastBmp?.let { postCanvasFrame(it, 1.0f, if (f < FPS * 2) banner else null) }
                            if (timeMs >= maxMs && f > FPS) break
                        }
                        lastBmp?.recycle()
                    } finally {
                        try { mmr.release() } catch (_: Exception) {}
                    }
                }
            }
            drainEncoder(true)
        } finally {
            try { codec.stop() } catch (_: Exception) {}
            try { codec.release() } catch (_: Exception) {}
            try { surface.release() } catch (_: Exception) {}
            if (muxerStarted) {
                try { muxer.stop() } catch (_: Exception) {}
            }
            try { muxer.release() } catch (_: Exception) {}
        }
    }
}
