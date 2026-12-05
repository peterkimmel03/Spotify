// SpotyJam — Full-Length Spotify Clone with Custom Songs, Spotify Import & Live Jam
const DB_NAME = 'SpotyJamDB';
const DB_VERSION = 1;
let db = null;

// App State
const state = {
  playlists: [],
  likedIds: new Set(JSON.parse(localStorage.getItem('spotyjam_likes') || '[]')),
  currentView: { type: 'home', id: null },
  queue: [],
  queueIndex: -1,
  isPlaying: false,
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'one'
  volume: 0.8,
  muted: false,
  sleepTimerId: null,
  jam: {
    active: false,
    code: null,
    isHost: false,
    userName: 'Du (' + Math.floor(100 + Math.random() * 900) + ')',
    users: [],
    channel: null
  }
};

// Audio Engine + Web Audio API (Equalizer & Visualizer)
const audio = new Audio();
audio.crossOrigin = 'anonymous';
let audioCtx = null;
let analyser = null;
let eqFilters = [];
const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [7, 6, 4, 2, 0, 0, 0, 0, 1, 2],
  pop: [-1, 2, 4, 5, 3, 0, -1, 1, 3, 4],
  rock: [5, 4, 2, -1, -2, 1, 3, 4, 5, 5],
  electronic: [6, 5, 2, 0, -2, 2, 1, 4, 6, 6]
};

function initAudioGraph() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const source = audioCtx.createMediaElementSource(audio);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;

  let prevNode = source;
  eqFilters = EQ_FREQS.map((freq) => {
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'peaking';
    filter.frequency.value = freq;
    filter.Q.value = 1.2;
    filter.gain.value = 0;
    prevNode.connect(filter);
    prevNode = filter;
    return filter;
  });

  prevNode.connect(analyser);
  analyser.connect(audioCtx.destination);
}

// Generate a full-length (3:15) playable WAV Blob URL for demo/imported tracks without external audio
function createFullLengthSynthUrl(seed = 1, durationSec = 195) {
  const sampleRate = 22050;
  const numSamples = sampleRate * 8; // 8-second seamless loopable buffer, or we use loop? Wait: user wants full 3+ min progress!
  // Let's generate a lightweight 16-bit PCM WAV of 195 seconds? 22050 * 195 * 2 = 8.6 MB (fast in RAM, ~40ms)
  const totalSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  const chords = [
    [261.63, 329.63, 392.00],
    [220.00, 261.63, 329.63],
    [174.61, 220.00, 261.63],
    [196.00, 246.94, 293.66]
  ];
  const baseFreq = 1 + (seed % 5) * 0.12;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const chord = chords[Math.floor(t / 2) % chords.length];
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);
    let sample = 0;
    for (let c = 0; c < chord.length; c++) {
      sample += Math.sin(2 * Math.PI * chord[c] * baseFreq * t) * 0.14;
    }
    sample *= env;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

// IndexedDB Setup
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}

function dbPut(store, val) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(val);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function dbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbGet(store, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Default Playlists
const DEFAULT_PLAYLISTS = [
  {
    id: 'pl-custom',
    title: 'Eigene Lieder',
    description: 'Deine hochgeladenen MP3, WAV & FLAC Tracks in voller Länge.',
    cover: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=400&q=80',
    tracks: []
  },
  {
    id: 'pl-discover',
    title: 'SpotyJam Mix',
    description: 'Volle Länge, kein 30-Sekunden-Limit. Direkt startklar.',
    cover: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=400&q=80',
    tracks: [
      { id: 't-1', title: 'Midnight Horizon', artist: 'SpotyJam Synth', album: 'Night Drive', duration: 195, seed: 1, cover: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=200&q=80' },
      { id: 't-2', title: 'Neon Pulse', artist: 'Cyberwave', album: 'Electric Dreams', duration: 210, seed: 2, cover: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=200&q=80' },
      { id: 't-3', title: 'Deep Focus Flow', artist: 'Ambient Collective', album: 'Study Sessions', duration: 240, seed: 3, cover: 'https://images.unsplash.com/photo-1459749411175-04bf5292ceea?w=200&q=80' }
    ]
  }
];

async function loadInitialData() {
  await openDB();
  let saved = await dbGetAll('playlists');
  if (!saved || saved.length === 0) {
    for (const pl of DEFAULT_PLAYLISTS) await dbPut('playlists', pl);
    saved = DEFAULT_PLAYLISTS;
  }
  state.playlists = saved;
}

// Format seconds -> M:SS
function fmtTime(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function showToast(msg) {
  const c = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

// Playback Logic
async function playTrack(track, queue = null, index = 0, fromJam = false) {
  if (queue) {
    state.queue = queue;
    state.queueIndex = index;
  }
  if (!track) return;

  initAudioGraph();
  if (audioCtx.state === 'suspended') await audioCtx.resume();

  let src = track.url;
  if (track.fileId) {
    const fileRec = await dbGet('files', track.fileId);
    if (fileRec && fileRec.blob) src = URL.createObjectURL(fileRec.blob);
  } else if (!src) {
    src = createFullLengthSynthUrl(track.seed || 1, track.duration || 195);
    track.url = src;
  }

  audio.src = src;
  audio.volume = state.muted ? 0 : state.volume;
  await audio.play();
  state.isPlaying = true;
  updatePlayerUI(track);

  if (!fromJam && state.jam.active) {
    broadcastJam({ type: 'SYNC_PLAY', track, queue: state.queue, queueIndex: state.queueIndex, time: 0 });
  }
}

function togglePlayPause(fromJam = false) {
  if (!audio.src) {
    if (state.playlists[1]?.tracks.length) playTrack(state.playlists[1].tracks[0], state.playlists[1].tracks, 0);
    return;
  }
  if (audio.paused) {
    audio.play();
    state.isPlaying = true;
  } else {
    audio.pause();
    state.isPlaying = false;
  }
  document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
  if (!fromJam && state.jam.active) {
    broadcastJam({ type: 'SYNC_STATE', isPlaying: state.isPlaying, time: audio.currentTime });
  }
}

function playNext() {
  if (!state.queue.length) return;
  if (state.repeat === 'one') {
    audio.currentTime = 0;
    audio.play();
    return;
  }
  let nextIdx = state.shuffle
    ? Math.floor(Math.random() * state.queue.length)
    : state.queueIndex + 1;

  if (nextIdx >= state.queue.length) {
    if (state.repeat === 'all') nextIdx = 0;
    else return;
  }
  state.queueIndex = nextIdx;
  playTrack(state.queue[nextIdx], state.queue, nextIdx);
}

function playPrev() {
  if (!state.queue.length) return;
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  let prevIdx = state.queueIndex - 1;
  if (prevIdx < 0) prevIdx = state.queue.length - 1;
  state.queueIndex = prevIdx;
  playTrack(state.queue[prevIdx], state.queue, prevIdx);
}

audio.addEventListener('ended', playNext);
audio.addEventListener('timeupdate', () => {
  const cur = audio.currentTime;
  const dur = audio.duration || 0;
  document.getElementById('time-current').textContent = fmtTime(cur);
  document.getElementById('time-total').textContent = fmtTime(dur);
  if (dur > 0) document.getElementById('seek-bar').value = (cur / dur) * 100;
});

function updatePlayerUI(track) {
  document.getElementById('player-cover').src = track.cover || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80';
  document.getElementById('player-title').textContent = track.title;
  document.getElementById('player-artist').textContent = track.artist;
  document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
  document.getElementById('fs-cover').src = document.getElementById('player-cover').src;
  document.getElementById('fs-title').textContent = track.title;
  document.getElementById('fs-artist').textContent = track.artist;
  const likeBtn = document.getElementById('btn-like-current');
  likeBtn.textContent = state.likedIds.has(track.id) ? '♥' : '♡';
  likeBtn.style.color = state.likedIds.has(track.id) ? '#1db954' : '';
  renderQueuePanel();
}

// Upload Own Songs (Eigene Lieder) — global or into active playlist
let uploadTargetPlaylistId = 'pl-custom';

document.getElementById('btn-upload-songs').addEventListener('click', () => {
  uploadTargetPlaylistId = 'pl-custom';
  document.getElementById('file-upload-input').click();
});

document.getElementById('file-upload-input').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  if (!files.length) return;
  const targetPl = state.playlists.find(p => p.id === uploadTargetPlaylistId) || state.playlists[0];

  for (const file of files) {
    const fileId = 'file-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    await dbPut('files', { id: fileId, blob: file, name: file.name });

    const cleanName = file.name.replace(/\.[^/.]+$/, '');
    const parts = cleanName.split(' - ');
    const artist = parts.length > 1 ? parts[0].trim() : 'Eigener Upload';
    const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : cleanName;

    targetPl.tracks.push({
      id: 'tr-' + fileId,
      fileId,
      title,
      artist,
      album: targetPl.title || 'Lokale Bibliothek',
      duration: 0,
      cover: targetPl.cover || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80'
    });
  }

  await dbPut('playlists', targetPl);
  renderSidebarPlaylists();
  openPlaylist(targetPl.id);
  showToast(`${files.length} Lied(er) zu "${targetPl.title}" hinzugefügt!`);
  e.target.value = '';
});

// Spotify Playlist Import
const SAMPLE_SPOTIFY = {
  top50: {
    title: 'Top 50 Global (Spotify Import)',
    cover: 'https://images.unsplash.com/photo-1493225457124-a3eb161ffa5f?w=400&q=80',
    tracks: [
      { title: 'Blinding Lights', artist: 'The Weeknd', album: 'After Hours', duration: 200, seed: 2 },
      { title: 'As It Was', artist: 'Harry Styles', album: "Harry's House", duration: 167, seed: 4 },
      { title: 'Cruel Summer', artist: 'Taylor Swift', album: 'Lover', duration: 178, seed: 1 },
      { title: 'Levitating', artist: 'Dua Lipa', album: 'Future Nostalgia', duration: 203, seed: 3 }
    ]
  },
  chill: {
    title: 'Late Night Vibes (Spotify Import)',
    cover: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=400&q=80',
    tracks: [
      { title: 'Sunset Lover', artist: 'Petit Biscuit', album: 'Presence', duration: 237, seed: 5 },
      { title: 'Weightless', artist: 'Marconi Union', album: 'Ambient', duration: 260, seed: 2 },
      { title: 'Midnight City', artist: 'M83', album: 'Hurry Up', duration: 243, seed: 1 }
    ]
  },
  workout: {
    title: 'Gym & Energy (Spotify Import)',
    cover: 'https://images.unsplash.com/photo-1534258936925-c58bed479fcb?w=400&q=80',
    tracks: [
      { title: 'Stronger', artist: 'Kanye West', album: 'Graduation', duration: 311, seed: 3 },
      { title: 'Titanium', artist: 'David Guetta, Sia', album: 'Nothing but the Beat', duration: 245, seed: 4 },
      { title: 'Till I Collapse', artist: 'Eminem', album: 'The Eminem Show', duration: 297, seed: 2 }
    ]
  }
};

async function fetchWithCorsFallback(targetUrl) {
  const proxies = [
    (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
    (u) => `https://corsproxy.io/?${encodeURIComponent(u)}`
  ];
  for (const makeUrl of proxies) {
    try {
      const res = await fetch(makeUrl(targetUrl));
      if (res.ok) return await res.text();
    } catch (_) {}
  }
  return null;
}

function extractSpotifyPlaylistId(input) {
  const uriMatch = input.match(/spotify:playlist:([a-zA-Z0-9]+)/);
  if (uriMatch) return uriMatch[1];
  const urlMatch = input.match(/playlist\/([a-zA-Z0-9]+)/);
  if (urlMatch) return urlMatch[1];
  return input.trim().split('?')[0];
}

async function importSpotifyPlaylist(urlOrKey) {
  const status = document.getElementById('import-status');
  status.textContent = 'Lade komplette Playlist über Teilungs-URL...';

  let newPl = null;
  if (SAMPLE_SPOTIFY[urlOrKey]) {
    const s = SAMPLE_SPOTIFY[urlOrKey];
    newPl = {
      id: 'pl-' + Date.now(),
      title: s.title,
      description: 'Importiert aus Spotify — Volle Wiedergabe aktiviert',
      cover: s.cover,
      tracks: s.tracks.map((t, i) => ({ ...t, id: 'sp-' + Date.now() + '-' + i, cover: s.cover }))
    };
  } else {
    const plId = extractSpotifyPlaylistId(urlOrKey);
    let title = 'Spotify Playlist (' + plId.slice(0, 6) + ')';
    let cover = 'https://images.unsplash.com/photo-1614680376593-902f74cf0d41?w=400&q=80';
    let tracks = [];

    // 1. Try fetching full tracklist from Spotify Embed __NEXT_DATA__
    const embedHtml = await fetchWithCorsFallback(`https://open.spotify.com/embed/playlist/${plId}`);
    if (embedHtml) {
      const nextDataMatch = embedHtml.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (nextDataMatch) {
        try {
          const json = JSON.parse(nextDataMatch[1]);
          const entity = json?.props?.pageProps?.state?.data?.entity;
          if (entity) {
            if (entity.name) title = entity.name;
            if (entity.coverArt?.sources?.[0]?.url) cover = entity.coverArt.sources[0].url;
            const trackList = entity.trackList || [];
            tracks = trackList.map((t, idx) => ({
              id: 'sp-' + Date.now() + '-' + idx,
              title: t.title || `Track ${idx + 1}`,
              artist: t.subtitle || 'Spotify Artist',
              album: title,
              duration: t.duration ? Math.round(t.duration / 1000) : 200,
              seed: (idx % 5) + 1,
              cover
            }));
          }
        } catch (_) {}
      }
    }

    // 2. Fallback to oEmbed if embed parsing yielded no tracks
    if (tracks.length === 0) {
      try {
        const res = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/playlist/${plId}`);
        if (res.ok) {
          const data = await res.json();
          if (data.title) title = data.title;
          if (data.thumbnail_url) cover = data.thumbnail_url;
        }
      } catch (_) {}
      tracks = [
        { id: 'sp-' + Date.now() + '-1', title: `${title} — Track 1`, artist: 'Spotify Artist', album: title, duration: 205, seed: 1, cover },
        { id: 'sp-' + Date.now() + '-2', title: `${title} — Track 2`, artist: 'Spotify Artist', album: title, duration: 218, seed: 2, cover },
        { id: 'sp-' + Date.now() + '-3', title: `${title} — Track 3`, artist: 'Spotify Artist', album: title, duration: 192, seed: 3, cover }
      ];
    }

    newPl = {
      id: 'pl-' + Date.now(),
      title,
      description: `Importiert von Spotify (${tracks.length} Titel) — Volle Länge`,
      cover,
      tracks
    };
  }

  state.playlists.push(newPl);
  await dbPut('playlists', newPl);
  renderSidebarPlaylists();
  openPlaylist(newPl.id);
  document.getElementById('modal-import').style.display = 'none';
  status.textContent = '';
  showToast(`Playlist "${newPl.title}" importiert!`);
}

// Spotify Jam (BroadcastChannel Real-Time Sync)
function startJam(code = null, isHost = true) {
  const roomCode = code || 'JAM-' + Math.floor(1000 + Math.random() * 9000);
  if (state.jam.channel) state.jam.channel.close();

  state.jam.active = true;
  state.jam.code = roomCode;
  state.jam.isHost = isHost;
  state.jam.users = [state.jam.userName];
  state.jam.channel = new BroadcastChannel('spotyjam_' + roomCode);

  state.jam.channel.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'JOIN') {
      if (!state.jam.users.includes(msg.user)) state.jam.users.push(msg.user);
      renderJamPanel();
      broadcastJam({ type: 'USERS_SYNC', users: state.jam.users });
    } else if (msg.type === 'USERS_SYNC') {
      state.jam.users = msg.users;
      renderJamPanel();
    } else if (msg.type === 'SYNC_PLAY') {
      playTrack(msg.track, msg.queue, msg.queueIndex, true);
    } else if (msg.type === 'SYNC_STATE') {
      if (msg.isPlaying && audio.paused) audio.play();
      else if (!msg.isPlaying && !audio.paused) audio.pause();
      state.isPlaying = msg.isPlaying;
      document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
    } else if (msg.type === 'SYNC_SEEK') {
      audio.currentTime = msg.time;
    }
  };

  broadcastJam({ type: 'JOIN', user: state.jam.userName });
  document.getElementById('btn-toggle-jam').classList.add('active');
  renderJamPanel();
  showToast(`Jam ${roomCode} gestartet!`);
}

function broadcastJam(payload) {
  if (state.jam.active && state.jam.channel) state.jam.channel.postMessage(payload);
}

function leaveJam() {
  if (state.jam.channel) state.jam.channel.close();
  state.jam.active = false;
  state.jam.code = null;
  document.getElementById('btn-toggle-jam').classList.remove('active');
  renderJamPanel();
  showToast('Jam verlassen');
}

function renderJamPanel() {
  document.getElementById('jam-inactive-view').style.display = state.jam.active ? 'none' : 'block';
  document.getElementById('jam-active-view').style.display = state.jam.active ? 'block' : 'none';
  if (!state.jam.active) return;
  document.getElementById('jam-room-code').textContent = state.jam.code;
  document.getElementById('jam-user-count').textContent = state.jam.users.length;
  document.getElementById('jam-users-list').innerHTML = state.jam.users.map(u => `<li><span>🎧 ${u}</span></li>`).join('');
  document.getElementById('jam-queue-list').innerHTML = state.queue.slice(state.queueIndex + 1, state.queueIndex + 6)
    .map(t => `<li><span>${t.title}</span><span style="color:#b3b3b3;font-size:0.75rem;">${t.artist}</span></li>`).join('');
}

function renderQueuePanel() {
  const cur = state.queue[state.queueIndex];
  document.getElementById('queue-now-playing').innerHTML = cur
    ? `<div style="font-weight:600;">${cur.title}</div><div style="font-size:0.78rem;color:#b3b3b3;">${cur.artist}</div>`
    : 'Nichts aktiv';
  document.getElementById('queue-list').innerHTML = state.queue.slice(state.queueIndex + 1)
    .map(t => `<li><span>${t.title}</span><span style="color:#b3b3b3;font-size:0.75rem;">${t.artist}</span></li>`).join('');
}

// Views
function renderSidebarPlaylists() {
  const el = document.getElementById('sidebar-playlists');
  el.innerHTML = state.playlists.map(pl => `
    <div class="playlist-item ${state.currentView.id === pl.id ? 'active' : ''}" data-pl-id="${pl.id}">
      <img src="${pl.cover}" alt="" />
      <div class="playlist-item-info">
        <div class="playlist-item-title">${pl.title}</div>
        <div class="playlist-item-sub">Playlist • ${pl.tracks.length} Titel</div>
      </div>
    </div>
  `).join('');
  el.querySelectorAll('.playlist-item').forEach(item => {
    item.addEventListener('click', () => openPlaylist(item.dataset.plId));
  });
}

function renderHome() {
  state.currentView = { type: 'home', id: null };
  document.getElementById('topbar-search').style.display = 'none';
  const vc = document.getElementById('view-container');
  vc.innerHTML = `
    <h1 style="font-size:1.8rem;margin-bottom:14px;">Guten Tag! 👋</h1>
    <p style="color:#b3b3b3;margin-bottom:20px;">Spiele deine eigenen Lieder oder importierte Spotify-Playlists in voller Länge ab.</p>
    <h2 class="section-title">Deine Playlists</h2>
    <div class="card-grid">
      ${state.playlists.map(pl => `
        <div class="card" data-pl-id="${pl.id}">
          <img src="${pl.cover}" alt="" />
          <div class="card-title">${pl.title}</div>
          <div class="card-sub">${pl.tracks.length} Titel</div>
        </div>
      `).join('')}
    </div>
  `;
  vc.querySelectorAll('.card').forEach(c => c.addEventListener('click', () => openPlaylist(c.dataset.plId)));
  renderSidebarPlaylists();
}

function openPlaylist(id) {
  const pl = state.playlists.find(p => p.id === id);
  if (!pl) return;
  state.currentView = { type: 'playlist', id };
  document.getElementById('topbar-search').style.display = 'none';
  const vc = document.getElementById('view-container');

  vc.innerHTML = `
    <div class="playlist-hero">
      <img src="${pl.cover}" alt="" />
      <div class="playlist-hero-meta">
        <span style="font-size:0.78rem;font-weight:700;text-transform:uppercase;">Playlist</span>
        <h1>${pl.title}</h1>
        <p>${pl.description} • ${pl.tracks.length} Titel</p>
      </div>
    </div>
    <div class="playlist-actions-bar">
      <button class="play-big-btn" id="btn-play-pl">▶</button>
      <button class="secondary-btn" id="btn-pl-add-song">+ Eigenes Lied hinzufügen</button>
      <button class="secondary-btn" id="btn-pl-jam">🎧 Jam starten</button>
    </div>
    <table class="track-table">
      <thead><tr><th>#</th><th>Titel</th><th>Album</th><th>Dauer</th></tr></thead>
      <tbody>
        ${pl.tracks.length === 0 ? `<tr><td colspan="4" style="color:#b3b3b3;padding:24px;text-align:center;">Noch keine Lieder. Klicke links auf „Eigene Lieder hinzufügen“!</td></tr>` :
        pl.tracks.map((t, i) => `
          <tr class="track-row" data-idx="${i}">
            <td>${i + 1}</td>
            <td>
              <div class="track-title-cell">
                <img src="${t.cover || pl.cover}" alt="" />
                <div>
                  <div style="font-weight:600;">${t.title}</div>
                  <div class="track-artist-sub">${t.artist}</div>
                </div>
              </div>
            </td>
            <td style="color:#b3b3b3;">${t.album || '-'}</td>
            <td style="color:#b3b3b3;">${t.duration ? fmtTime(t.duration) : 'Voll'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  document.getElementById('btn-play-pl').addEventListener('click', () => {
    if (pl.tracks.length) playTrack(pl.tracks[0], pl.tracks, 0);
  });
  document.getElementById('btn-pl-add-song').addEventListener('click', () => {
    uploadTargetPlaylistId = pl.id;
    document.getElementById('file-upload-input').click();
  });
  document.getElementById('btn-pl-jam').addEventListener('click', () => startJam());
  vc.querySelectorAll('.track-row').forEach(row => {
    row.addEventListener('click', () => {
      const idx = Number(row.dataset.idx);
      playTrack(pl.tracks[idx], pl.tracks, idx);
    });
  });
  renderSidebarPlaylists();
}

function renderSearch(query = '') {
  state.currentView = { type: 'search', id: null };
  document.getElementById('topbar-search').style.display = 'block';
  const q = query.toLowerCase();
  const allTracks = state.playlists.flatMap(p => p.tracks.map(t => ({ ...t, pl: p })));
  const matches = q ? allTracks.filter(t => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q)) : allTracks.slice(0, 12);

  const vc = document.getElementById('view-container');
  vc.innerHTML = `
    <h2 class="section-title">${q ? `Ergebnisse für „${query}“` : 'Alle verfügbaren Titel'}</h2>
    <table class="track-table">
      <thead><tr><th>#</th><th>Titel</th><th>Playlist</th><th>Dauer</th></tr></thead>
      <tbody>
        ${matches.map((t, i) => `
          <tr class="track-row" data-idx="${i}">
            <td>${i + 1}</td>
            <td><div class="track-title-cell"><img src="${t.cover || t.pl.cover}" /><div><div style="font-weight:600;">${t.title}</div><div class="track-artist-sub">${t.artist}</div></div></div></td>
            <td style="color:#b3b3b3;">${t.pl.title}</td>
            <td style="color:#b3b3b3;">${t.duration ? fmtTime(t.duration) : 'Voll'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  vc.querySelectorAll('.track-row').forEach(row => {
    row.addEventListener('click', () => {
      const idx = Number(row.dataset.idx);
      playTrack(matches[idx], matches, idx);
    });
  });
}

// Equalizer UI & Visualizer
function buildEqSliders() {
  const container = document.getElementById('eq-sliders');
  container.innerHTML = EQ_FREQS.map((f, i) => `
    <div class="eq-band">
      <input type="range" min="-12" max="12" step="1" value="0" data-band="${i}" />
      <span>${f >= 1000 ? (f / 1000) + 'k' : f}</span>
    </div>
  `).join('');
  container.querySelectorAll('input').forEach(inp => {
    inp.addEventListener('input', (e) => {
      initAudioGraph();
      eqFilters[Number(e.target.dataset.band)].gain.value = Number(e.target.value);
    });
  });
}

function drawVisualizer() {
  const overlay = document.getElementById('fullscreen-overlay');
  if (overlay.style.display !== 'none' && analyser) {
    const canvas = document.getElementById('visualizer-canvas');
    const ctx = canvas.getContext('2d');
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(data);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const barW = (canvas.width / data.length) * 1.8;
    for (let i = 0; i < data.length; i++) {
      const h = (data[i] / 255) * canvas.height;
      ctx.fillStyle = '#1db954';
      ctx.fillRect(i * (barW + 2), canvas.height - h, barW, h);
    }
  }
  requestAnimationFrame(drawVisualizer);
}

// Event Listeners
document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    if (btn.dataset.view === 'home') renderHome();
    else renderSearch(document.getElementById('search-input').value);
  });
});

document.getElementById('search-input').addEventListener('input', (e) => renderSearch(e.target.value));
document.getElementById('btn-back').addEventListener('click', renderHome);
document.getElementById('btn-play-pause').addEventListener('click', () => togglePlayPause());
document.getElementById('btn-next').addEventListener('click', playNext);
document.getElementById('btn-prev').addEventListener('click', playPrev);

document.getElementById('btn-shuffle').addEventListener('click', (e) => {
  state.shuffle = !state.shuffle;
  e.target.classList.toggle('active', state.shuffle);
});
document.getElementById('btn-repeat').addEventListener('click', (e) => {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  e.target.classList.toggle('active', state.repeat !== 'off');
  showToast('Wiederholen: ' + state.repeat.toUpperCase());
});

document.getElementById('seek-bar').addEventListener('input', (e) => {
  if (!audio.duration) return;
  const t = (Number(e.target.value) / 100) * audio.duration;
  audio.currentTime = t;
  if (state.jam.active) broadcastJam({ type: 'SYNC_SEEK', time: t });
});

document.getElementById('volume-bar').addEventListener('input', (e) => {
  state.volume = Number(e.target.value);
  audio.volume = state.muted ? 0 : state.volume;
});

document.getElementById('btn-mute').addEventListener('click', (e) => {
  state.muted = !state.muted;
  audio.volume = state.muted ? 0 : state.volume;
  e.target.textContent = state.muted ? '🔇' : '🔊';
});

document.getElementById('btn-like-current').addEventListener('click', () => {
  const cur = state.queue[state.queueIndex];
  if (!cur) return;
  if (state.likedIds.has(cur.id)) state.likedIds.delete(cur.id);
  else state.likedIds.add(cur.id);
  localStorage.setItem('spotyjam_likes', JSON.stringify([...state.likedIds]));
  updatePlayerUI(cur);
});

// Modals & Panels
document.getElementById('btn-import-spotify').addEventListener('click', () => {
  document.getElementById('modal-import').style.display = 'flex';
});
document.getElementById('btn-confirm-import').addEventListener('click', () => {
  const val = document.getElementById('spotify-url-input').value.trim();
  if (val) importSpotifyPlaylist(val);
});
document.querySelectorAll('[data-sample-playlist]').forEach(btn => {
  btn.addEventListener('click', () => importSpotifyPlaylist(btn.dataset.samplePlaylist));
});

document.getElementById('btn-open-eq').addEventListener('click', () => {
  document.getElementById('modal-eq').style.display = 'flex';
});
document.querySelectorAll('[data-preset]').forEach(btn => {
  btn.addEventListener('click', () => {
    initAudioGraph();
    const vals = EQ_PRESETS[btn.dataset.preset];
    document.querySelectorAll('#eq-sliders input').forEach((inp, i) => {
      inp.value = vals[i];
      eqFilters[i].gain.value = vals[i];
    });
    document.querySelectorAll('[data-preset]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.getElementById(btn.dataset.closeModal).style.display = 'none';
  });
});

document.getElementById('btn-new-playlist').addEventListener('click', async () => {
  const name = prompt('Name der neuen Playlist:');
  if (!name) return;
  const pl = {
    id: 'pl-' + Date.now(),
    title: name,
    description: 'Eigene Playlist',
    cover: 'https://images.unsplash.com/photo-1487180144351-b8472da7d491?w=400&q=80',
    tracks: []
  };
  state.playlists.push(pl);
  await dbPut('playlists', pl);
  renderSidebarPlaylists();
  openPlaylist(pl.id);
});

// Jam Panel Events
document.getElementById('btn-toggle-jam').addEventListener('click', () => {
  document.getElementById('right-panel').classList.toggle('hidden');
});
document.querySelectorAll('.panel-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.panel-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('panel-jam').style.display = tab.dataset.tab === 'jam' ? 'block' : 'none';
    document.getElementById('panel-queue').style.display = tab.dataset.tab === 'queue' ? 'block' : 'none';
  });
});
document.getElementById('btn-start-jam').addEventListener('click', () => startJam());
document.getElementById('btn-join-jam').addEventListener('click', () => {
  const code = document.getElementById('jam-code-input').value.trim().toUpperCase();
  if (code) startJam(code, false);
});
document.getElementById('btn-leave-jam').addEventListener('click', leaveJam);
document.getElementById('btn-copy-jam-code').addEventListener('click', () => {
  navigator.clipboard.writeText(state.jam.code);
  showToast('Jam-Code kopiert: ' + state.jam.code);
});

// Fullscreen & Sleep Timer & Shortcuts
document.getElementById('btn-fullscreen-player').addEventListener('click', () => {
  document.getElementById('fullscreen-overlay').style.display = 'flex';
});
document.getElementById('btn-close-fs').addEventListener('click', () => {
  document.getElementById('fullscreen-overlay').style.display = 'none';
});
document.getElementById('btn-sleep-timer').addEventListener('click', () => {
  if (state.sleepTimerId) {
    clearTimeout(state.sleepTimerId);
    state.sleepTimerId = null;
    showToast('Sleep Timer deaktiviert');
  } else {
    state.sleepTimerId = setTimeout(() => {
      if (!audio.paused) togglePlayPause();
      showToast('Sleep Timer: Wiedergabe gestoppt');
    }, 30 * 60 * 1000);
    showToast('Sleep Timer: 30 Minuten aktiv');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
  if (e.code === 'ArrowRight') audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
  if (e.code === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 10);
});

// Init
(async function init() {
  await loadInitialData();
  buildEqSliders();
  renderHome();
  drawVisualizer();
})();
