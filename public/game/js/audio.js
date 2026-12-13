(function (global) {
  'use strict';

  const LD = (global.LevelDevil = global.LevelDevil || {});
  const resolveAsset = (rel) => `${LD.ASSET_BASE || ''}${rel}`;

  // Exact mapping from _modules/soundmanager.lua
  const SFX_FILES = {
    jump: 'assets/audio/jump.ogg',
    step: 'assets/audio/step.ogg',
    defeat: 'assets/audio/defeat.ogg',
    'door-enter': 'assets/audio/door-enter.ogg',
    'door-close': 'assets/audio/door-close.ogg',
    'level-load': 'assets/audio/level-load.ogg',
    transition: 'assets/audio/transition.ogg',
    'shift-1': 'assets/audio/shift-1.ogg',
    'shift-2': 'assets/audio/shift-2.ogg',
    'ui-click': 'assets/audio/ui-click.ogg',
    key: 'assets/audio/key.ogg',
    coin: 'assets/audio/coin.ogg',
    spring: 'assets/audio/spring.ogg',
    bullet: 'assets/audio/bullet.ogg',
    saw: 'assets/audio/saw.ogg',
    thud: 'assets/audio/thud.ogg',
    bite: 'assets/audio/bite.ogg',
  };

  const MUSIC_FILES = {
    theme: 'assets/audio/theme.ogg',
    gameplay1: 'assets/audio/gameplay-1.ogg',
    gameplay2: 'assets/audio/gameplay-2.ogg',
    boss1: 'assets/audio/boss-1.ogg',
  };

  // Exact trap_sfx lookup from soundmanager.lua
  const TRAP_SFX_MAP = {
    none: null,
    whoosh: 'shift-1',
    whoosh_light: 'shift-2',
    coin: 'coin',
    spring: 'spring',
    crush: 'defeat',
    button: 'ui-click',
    thud: 'thud',
    bullet: 'bullet',
  };

  const POOL_SIZE = 4;

  class SoundFX {
    constructor() {
      this.muted = false;
      this.unlocked = false;
      this.pools = {};
      this.poolIdx = {};
      this.musicTracks = {};
      this.currentMusicKey = null;
      this.sfxVolume = 0.85;
      this.musicVolume = 0.42;

    }

    music(key) {
      if (typeof Audio === 'undefined' || !MUSIC_FILES[key]) return null;
      if (!this.musicTracks[key]) {
        const track = new Audio(resolveAsset(MUSIC_FILES[key]));
        track.loop = true;
        track.volume = this.musicVolume;
        this.musicTracks[key] = track;
      }
      return this.musicTracks[key];
    }

    ensureContext() {
      this.unlocked = true;
      if (!this.muted && this.currentMusicKey) {
        const track = this.music(this.currentMusicKey);
        if (track && track.paused) {
          track.play().catch(() => {});
        }
      }
    }

    setMuted(muted) {
      this.muted = !!muted;
      if (this.muted) {
        for (const pool of Object.values(this.pools)) for (const clip of pool) clip.pause();
      }
      for (const track of Object.values(this.musicTracks)) {
        if (this.muted) {
          track.pause();
        }
      }
      if (!this.muted && this.unlocked && this.currentMusicKey) {
        const track = this.music(this.currentMusicKey);
        if (track) track.play().catch(() => {});
      }
    }

    playMusic(key) {
      if (this.currentMusicKey === key) {
        if (!this.muted && this.unlocked) {
          const cur = this.music(key);
          if (cur && cur.paused) cur.play().catch(() => {});
        }
        return;
      }
      if (this.currentMusicKey && this.musicTracks[this.currentMusicKey]) {
        const prev = this.musicTracks[this.currentMusicKey];
        prev.pause();
        prev.currentTime = 0;
      }
      this.currentMusicKey = key;
      if (!this.muted && this.unlocked && key) {
        const next = this.music(key);
        if (!next) return;
        next.volume = this.musicVolume;
        next.play().catch(() => {});
      }
    }

    play(name, volumeMult = 1) {
      if (this.muted || !name) return;
      if (typeof Audio === 'undefined' || !SFX_FILES[name]) return;
      const pool = this.pools[name] ||= [];
      let audio = pool.find(a => a.paused || a.ended);
      if (!audio && pool.length < POOL_SIZE) {
        audio = new Audio(resolveAsset(SFX_FILES[name]));
        pool.push(audio);
      }
      if (!audio) {
        const index = this.poolIdx[name] || 0;
        audio = pool[index];
        this.poolIdx[name] = (index + 1) % POOL_SIZE;
      }
      try {
        audio.pause();
        audio.currentTime = 0;
        audio.volume = Math.min(1, this.sfxVolume * volumeMult);
        audio.play().catch(() => {});
      } catch (_) {}
    }

    stopAll() {
      for (const pool of Object.values(this.pools)) {
        for (const clip of pool) {
          try { clip.pause(); clip.currentTime = 0; } catch (_) {}
        }
      }
      for (const track of Object.values(this.musicTracks)) {
        try { track.pause(); track.currentTime = 0; } catch (_) {}
      }
      this.currentMusicKey = null;
    }

    playTrapSfx(tiledSfxName) {
      if (!tiledSfxName || tiledSfxName === 'none') return;
      const mapped = TRAP_SFX_MAP[tiledSfxName] || 'shift-1';
      if (mapped) this.play(mapped);
    }

    jump() { this.play('jump'); }
    step() { this.play('step', 0.7); }
    death() { this.play('defeat'); }
    levelLoad() { this.play('level-load', 0.85); }
    doorEnter() { this.play('door-enter'); }
    doorClose() { this.play('door-close', 0.85); }
    transition() { this.play('transition', 0.8); }
    uiClick() { this.play('ui-click', 0.85); }
    trap() { this.play('shift-1'); }
    trapLight() { this.play('shift-2'); }
    spike() { this.play('shift-1'); }
    spring() { this.play('spring'); }
    key() { this.play('key'); }
    coin() { this.play('coin'); }
    curse() { this.play('shift-2'); }
    thud() { this.play('thud'); }
    win() { this.play('door-enter'); }
  }

  LD.sfx = new SoundFX();
})(window);
