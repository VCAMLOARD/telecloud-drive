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
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.Surface
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer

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
        audioUri: Uri? = null,
        audioStreamUrl: String? = null,
        lyricLines: List<String> = emptyList(),
        burnLyricsOverlay: Boolean = true,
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
        val rawVideoMp4 = File(workDir, "video_raw.mp4")
        val finalMp4 = File(workDir, "highlight_final.mp4")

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

            onProgress("Rendering frames (${localFiles.size} items)...")
            val activeLyrics = if (burnLyricsOverlay) lyricLines else emptyList()
            val totalDurationUs = encodeClipsToMp4(
                items = localFiles,
                outFile = rawVideoMp4,
                clipTitle = clipTitle,
                photoSeconds = photoSeconds,
                videoMaxSeconds = videoMaxSeconds,
                lyricLines = activeLyrics,
                onProgress = onProgress
            )

            var audioSourceFile: File? = null
            if (audioUri != null) {
                onProgress("Preparing selected audio track...")
                val dstAudio = File(workDir, "bgm_local")
                context.contentResolver.openInputStream(audioUri)?.use { inp ->
                    FileOutputStream(dstAudio).use { out -> inp.copyTo(out) }
                }
                if (dstAudio.length() > 0L) audioSourceFile = dstAudio
            } else if (!audioStreamUrl.isNullOrBlank()) {
                onProgress("Downloading soundtrack...")
                val dstAudio = File(workDir, "bgm_remote")
                FileOutputStream(dstAudio).use { fos ->
                    api.downloadUrlToStream(audioStreamUrl, fos)
                }
                if (dstAudio.length() > 0L) audioSourceFile = dstAudio
            }

            var outputMp4 = rawVideoMp4
            if (audioSourceFile != null && totalDurationUs > 0L) {
                onProgress("Mixing background music into MP4...")
                val mixedOk = try {
                    muxVideoWithAudioTranscode(rawVideoMp4, audioSourceFile, finalMp4, totalDurationUs, workDir)
                } catch (_: Exception) {
                    false
                }
                if (mixedOk && finalMp4.exists() && finalMp4.length() > 0L) {
                    outputMp4 = finalMp4
                }
            }

            val notes = mutableListOf<String>()
            if (!uploadToDrivePath.isNullOrBlank()) {
                onProgress("Uploading clip to TeleCloud Drive...")
                FileInputStream(outputMp4).use { fis ->
                    api.uploadChunked(
                        targetPath = uploadToDrivePath,
                        size = outputMp4.length(),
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
                saveMp4ToMovies(context, outputMp4, fileName)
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

    private fun drawCenteredFrame(canvas: Canvas, bmp: Bitmap, zoom: Float, overlayText: String?) {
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

        if (!overlayText.isNullOrBlank()) {
            val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(175, 11, 17, 32) }
            val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = 34f
                textAlign = Paint.Align.CENTER
                isFakeBoldText = true
            }
            val clean = overlayText.take(54)
            val tw = textPaint.measureText(clean)
            val left = ((WIDTH - tw) / 2f - 34f).coerceAtLeast(40f)
            val right = ((WIDTH + tw) / 2f + 34f).coerceAtMost(WIDTH - 40f)
            canvas.drawRoundRect(left, HEIGHT - 104f, right, HEIGHT - 36f, 22f, 22f, bgPaint)
            canvas.drawText(clean, WIDTH / 2f, HEIGHT - 58f, textPaint)
        }
    }

    private fun encodeClipsToMp4(
        items: List<Pair<DriveEntry, File>>,
        outFile: File,
        clipTitle: String,
        photoSeconds: Float,
        videoMaxSeconds: Float,
        lyricLines: List<String>,
        onProgress: (String) -> Unit
    ): Long {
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

        val photoFrames = (photoSeconds.coerceIn(1.5f, 8f) * FPS).toInt()
        val videoFrames = (videoMaxSeconds.coerceIn(2f, 15f) * FPS).toInt()
        val estTotalFrames = items.sumOf { (e, _) -> if (e.ext in SyncRule.IMAGE_EXTS) photoFrames else videoFrames }.coerceAtLeast(1)
        var drawnIndex = 0

        fun postCanvasFrame(bmp: Bitmap, zoom: Float, title: String?) {
            val lyric = if (lyricLines.isNotEmpty()) {
                val lIdx = ((drawnIndex * lyricLines.size) / estTotalFrames).coerceIn(0, lyricLines.size - 1)
                lyricLines[lIdx]
            } else title
            val canvas = surface.lockCanvas(null)
            try {
                drawCenteredFrame(canvas, bmp, zoom, lyric)
            } finally {
                surface.unlockCanvasAndPost(canvas)
            }
            drawnIndex++
            drainEncoder(false)
        }

        try {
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
                        val stepFrames = 2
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
        return outFrameIndex * frameDurationUs
    }

    private fun muxVideoWithAudioTranscode(
        videoMp4: File,
        audioFile: File,
        outMp4: File,
        maxDurationUs: Long,
        workDir: File
    ): Boolean {
        val aacTemp = File(workDir, "bgm_aac.m4a")
        val aacOk = encodeAudioToAacM4a(audioFile, aacTemp, maxDurationUs)
        if (!aacOk || !aacTemp.exists()) return false

        val vExt = MediaExtractor()
        val aExt = MediaExtractor()
        var muxer: MediaMuxer? = null
        return try {
            vExt.setDataSource(videoMp4.absolutePath)
            var vSrcTrack = -1
            for (i in 0 until vExt.trackCount) {
                val fmt = vExt.getTrackFormat(i)
                if (fmt.getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true) {
                    vSrcTrack = i; break
                }
            }
            aExt.setDataSource(aacTemp.absolutePath)
            var aSrcTrack = -1
            for (i in 0 until aExt.trackCount) {
                val fmt = aExt.getTrackFormat(i)
                if (fmt.getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true) {
                    aSrcTrack = i; break
                }
            }
            if (vSrcTrack < 0 || aSrcTrack < 0) return false

            vExt.selectTrack(vSrcTrack)
            aExt.selectTrack(aSrcTrack)
            muxer = MediaMuxer(outMp4.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val vDst = muxer.addTrack(vExt.getTrackFormat(vSrcTrack))
            val aDst = muxer.addTrack(aExt.getTrackFormat(aSrcTrack))
            muxer.start()

            val buf = ByteBuffer.allocate(512 * 1024)
            val info = MediaCodec.BufferInfo()
            while (true) {
                info.offset = 0
                info.size = vExt.readSampleData(buf, 0)
                if (info.size < 0) break
                info.presentationTimeUs = vExt.sampleTime
                info.flags = if ((vExt.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                muxer.writeSampleData(vDst, buf, info)
                vExt.advance()
            }
            while (true) {
                info.offset = 0
                info.size = aExt.readSampleData(buf, 0)
                if (info.size < 0) break
                val pts = aExt.sampleTime
                if (pts > maxDurationUs) break
                info.presentationTimeUs = pts
                info.flags = 0
                muxer.writeSampleData(aDst, buf, info)
                aExt.advance()
            }
            muxer.stop()
            true
        } catch (_: Exception) {
            false
        } finally {
            try { vExt.release() } catch (_: Exception) {}
            try { aExt.release() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
        }
    }

    private fun encodeAudioToAacM4a(srcAudio: File, dstM4a: File, targetDurationUs: Long): Boolean {
        val ext = MediaExtractor()
        var decoder: MediaCodec? = null
        var encoder: MediaCodec? = null
        var muxer: MediaMuxer? = null
        var muxStarted = false
        var audioTrack = -1
        return try {
            ext.setDataSource(srcAudio.absolutePath)
            var srcTrack = -1
            var srcFmt: MediaFormat? = null
            for (i in 0 until ext.trackCount) {
                val f = ext.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    srcTrack = i; srcFmt = f; break
                }
            }
            if (srcTrack < 0 || srcFmt == null) return false
            ext.selectTrack(srcTrack)

            val srcMime = srcFmt.getString(MediaFormat.KEY_MIME)!!
            val sampleRate = if (srcFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) srcFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 44100
            val channels = if (srcFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) srcFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 2

            val aacFmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, channels).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 64 * 1024)
            }
            encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
            encoder.configure(aacFmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            encoder.start()

            decoder = MediaCodec.createDecoderByType(srcMime)
            decoder.configure(srcFmt, null, null, 0)
            decoder.start()

            muxer = MediaMuxer(dstM4a.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

            val decInfo = MediaCodec.BufferInfo()
            val encInfo = MediaCodec.BufferInfo()
            var decEos = false
            var encDone = false
            var loopOffsetUs = 0L
            var maxSeenPtsUs = 0L
            var totalOutPtsUs = 0L

            while (!encDone) {
                if (!decEos) {
                    val inIdx = decoder.dequeueInputBuffer(5000)
                    if (inIdx >= 0) {
                        val ib = decoder.getInputBuffer(inIdx)!!
                        val sz = ext.readSampleData(ib, 0)
                        if (sz < 0) {
                            if (totalOutPtsUs + maxSeenPtsUs < targetDurationUs && maxSeenPtsUs > 0L) {
                                loopOffsetUs += maxSeenPtsUs + 20_000L
                                ext.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
                                maxSeenPtsUs = 0L
                                val sz2 = ext.readSampleData(ib, 0)
                                if (sz2 > 0) {
                                    decoder.queueInputBuffer(inIdx, 0, sz2, ext.sampleTime, 0)
                                    ext.advance()
                                } else {
                                    decoder.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                    decEos = true
                                }
                            } else {
                                decoder.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                decEos = true
                            }
                        } else {
                            val st = ext.sampleTime
                            if (st > maxSeenPtsUs) maxSeenPtsUs = st
                            if (loopOffsetUs + st > targetDurationUs + 200_000L) {
                                decoder.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                decEos = true
                            } else {
                                decoder.queueInputBuffer(inIdx, 0, sz, loopOffsetUs + st, 0)
                                ext.advance()
                            }
                        }
                    }
                }

                val decOut = decoder.dequeueOutputBuffer(decInfo, 5000)
                if (decOut >= 0) {
                    val pcm = decoder.getOutputBuffer(decOut)
                    if (pcm != null && decInfo.size > 0) {
                        pcm.position(decInfo.offset)
                        pcm.limit(decInfo.offset + decInfo.size)
                        val ei = encoder.dequeueInputBuffer(10_000)
                        if (ei >= 0) {
                            val eb = encoder.getInputBuffer(ei)!!
                            eb.clear()
                            val take = minOf(decInfo.size, eb.remaining())
                            val dup = pcm.slice()
                            dup.limit(take)
                            eb.put(dup)
                            encoder.queueInputBuffer(ei, 0, take, decInfo.presentationTimeUs, 0)
                            totalOutPtsUs = decInfo.presentationTimeUs
                        }
                    }
                    val wasEnd = (decInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                    decoder.releaseOutputBuffer(decOut, false)
                    if (wasEnd) {
                        val ei = encoder.dequeueInputBuffer(10_000)
                        if (ei >= 0) encoder.queueInputBuffer(ei, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                    }
                }

                while (true) {
                    val encOut = encoder.dequeueOutputBuffer(encInfo, 2000)
                    if (encOut == MediaCodec.INFO_TRY_AGAIN_LATER) break
                    if (encOut == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        if (!muxStarted) {
                            audioTrack = muxer.addTrack(encoder.outputFormat)
                            muxer.start()
                            muxStarted = true
                        }
                    } else if (encOut >= 0) {
                        val eb = encoder.getOutputBuffer(encOut)
                        if (eb != null && (encInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 && encInfo.size > 0 && muxStarted) {
                            eb.position(encInfo.offset)
                            eb.limit(encInfo.offset + encInfo.size)
                            muxer.writeSampleData(audioTrack, eb, encInfo)
                        }
                        val eos = (encInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                        encoder.releaseOutputBuffer(encOut, false)
                        if (eos) { encDone = true; break }
                    }
                }
            }
            if (muxStarted) muxer.stop()
            muxStarted
        } catch (_: Exception) {
            false
        } finally {
            try { ext.release() } catch (_: Exception) {}
            try { decoder?.stop(); decoder?.release() } catch (_: Exception) {}
            try { encoder?.stop(); encoder?.release() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
        }
    }
}
