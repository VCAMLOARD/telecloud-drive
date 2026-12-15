'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm } = require('./index-store');

class RenderQueueStore {
  constructor({ dataDir, log }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'render-jobs.json');
    this.log = log || (() => {});
    this.jobs = [];
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.jobs)) {
        this.jobs = raw.jobs.slice(0, 100);
      }
    } catch {}
  }

  _save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ jobs: this.jobs }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  listJobs() {
    return this.jobs.slice().sort((a, b) => b.createdAt - a.createdAt);
  }

  createJob(payload = {}) {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const items = rawItems.map((p) => norm(p)).filter(Boolean).slice(0, 32);
    if (!items.length) {
      throw Object.assign(new Error('Select at least 1 photo or video for the highlight clip.'), { status: 400 });
    }
    const now = Date.now();
    const id = `rj_${crypto.randomBytes(6).toString('hex')}`;
    const title = String(payload.title || 'Highlight_Reel').trim().slice(0, 80) || 'Highlight_Reel';
    const validMusic = ['none', 'drive_file', 'gemini_lyria', 'colab_acestep'].includes(payload.musicMode)
      ? payload.musicMode
      : 'none';
    const validLyrics = ['none', 'custom', 'gemini'].includes(payload.lyricsMode)
      ? payload.lyricsMode
      : 'none';

    const job = {
      id,
      status: 'queued',
      title,
      items,
      photoSeconds: Math.max(1.5, Math.min(8, Number(payload.photoSeconds || 3))),
      videoMaxSeconds: Math.max(2, Math.min(15, Number(payload.videoMaxSeconds || 5))),
      musicMode: validMusic,
      musicPath: payload.musicPath ? norm(payload.musicPath) : '',
      musicMood: String(payload.musicMood || '').trim().slice(0, 240),
      randomMood: Boolean(payload.randomMood),
      lyricsMode: validLyrics,
      lyricsText: String(payload.lyricsText || '').trim().slice(0, 4000),
      burnLyricsOverlay: payload.burnLyricsOverlay !== false,
      outputFolder: payload.outputFolder ? norm(payload.outputFolder) : '/Highlights',
      encrypt: Boolean(payload.encrypt),
      targetWorker: payload.targetWorker === 'kaggle' ? 'kaggle' : 'colab',
      resultPath: '',
      progressNote: 'Waiting for Colab/Kaggle Cloud GPU worker...',
      error: '',
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.unshift(job);
    if (this.jobs.length > 60) this.jobs.length = 60;
    this._save();
    this.log(`Queued cloud GPU render job ${job.id} (${items.length} items, music=${job.musicMode})`);
    return job;
  }

  claimNextJob(workerLabel = 'cloud-gpu') {
    const queued = this.jobs
      .slice()
      .reverse()
      .find((j) => j.status === 'queued');
    if (!queued) return null;
    queued.status = 'processing';
    queued.progressNote = `Claimed by ${String(workerLabel || 'cloud-gpu').slice(0, 40)}`;
    queued.updatedAt = Date.now();
    this._save();
    return queued;
  }

  updateJob(id, patch = {}) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw Object.assign(new Error('Render job not found'), { status: 404 });
    if (['queued', 'processing', 'done', 'failed'].includes(patch.status)) {
      job.status = patch.status;
    }
    if (typeof patch.progressNote === 'string') {
      job.progressNote = patch.progressNote.slice(0, 300);
    }
    if (typeof patch.resultPath === 'string') {
      job.resultPath = patch.resultPath ? norm(patch.resultPath) : '';
    }
    if (typeof patch.error === 'string') {
      job.error = patch.error.slice(0, 500);
    }
    if (typeof patch.lyricsText === 'string' && patch.lyricsText.trim()) {
      job.lyricsText = patch.lyricsText.slice(0, 4000);
    }
    job.updatedAt = Date.now();
    this._save();
    return job;
  }

  deleteJob(id) {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length !== before) {
      this._save();
      return true;
    }
    return false;
  }
}

module.exports = { RenderQueueStore };
