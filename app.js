// SpotyJam — Spotify player with custom songs, playlist import, delete & live jam
const DB_NAME = 'SpotyJamDB';
const DB_VERSION = 1;
const SPOTIFY_CLIENT_ID = '6820409f71914127b9b4137c3c555e6c';
const SPOTIFY_REDIRECT_URI = location.protocol === 'https:'
  ? new URL('index.html', location.href).href
  : 'http://127.0.0.1:8123/index.html';
const SPOTIFY_SESSION_CLIENT_ID_KEY = 'spotify_session_client_id';
if (sessionStorage.getItem(SPOTIFY_SESSION_CLIENT_ID_KEY) !== SPOTIFY_CLIENT_ID) {
  sessionStorage.removeItem('spotify_refresh_token');
  sessionStorage.setItem(SPOTIFY_SESSION_CLIENT_ID_KEY, SPOTIFY_CLIENT_ID);
}
const SPOTIFY_SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state'
].join(' ');
let db = null;
const cloud = window.SpotyJamCloud;
let cloudReady = false;
let cloudApplyingRemote = false;
let cloudPollTimer = null;
let cloudPollErrorShown = false;
let pendingCloudSaves = 0;
let lastCloudUpdatedAt = '';
let cloudSaveChain = Promise.resolve();

function loadLikedIds() {
  try {
    const likedIds = JSON.parse(localStorage.getItem('spotyjam_likes') || '[]');
    return new Set(Array.isArray(likedIds) ? likedIds.filter(id => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

// App State
const state = {
  playlists: [],
  likedIds: loadLikedIds(),
  currentView: { type: 'home', id: null },
  queue: [],
  queueIndex: -1,
  priorityQueueCount: 0,
  isPlaying: false,
  spotifyEmbedActive: false,
  spotifySdkActive: false,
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

let spotifyAccessToken = '';
let spotifyAccessTokenExpiresAt = 0;
let spotifyPlayer = null;
let spotifyDeviceId = '';
let spotifySdkLoadPromise = null;
let spotifyConnectedAccount = null;
let spotifyCurrentTrackId = '';
let spotifyQueueMonitorId = null;
let spotifyQueueMonitorBusy = false;
let spotifyManualQueue = false;
let spotifyAdvanceLocked = false;
let spotifyQueueMonitorErrorShown = false;
let spotifyLastObservedState = null;

function advanceSpotifyQueueIfEnded(playerState) {
  const currentTrackId = playerState.track_window?.current_track?.id || '';
  const position = Number(playerState.position) || 0;
  const duration = Number(playerState.duration) || 0;
  const sameTrack = currentTrackId &&
    spotifyLastObservedState?.trackId === currentTrackId;
  const ended = playerState.paused && duration > 0 && (
    position >= duration - 1000 ||
    (sameTrack &&
      spotifyLastObservedState.duration > 0 &&
      spotifyLastObservedState.position >= spotifyLastObservedState.duration - 1500 &&
      position <= 1000)
  );

  if (!sameTrack) spotifyAdvanceLocked = false;
  if (spotifyManualQueue && state.spotifySdkActive && state.queue.length &&
      ended && !spotifyAdvanceLocked) {
    spotifyAdvanceLocked = true;
    playNext();
  } else if (!playerState.paused || !sameTrack || position < duration - 1500) {
    spotifyAdvanceLocked = false;
  }

  spotifyLastObservedState = currentTrackId
    ? { trackId: currentTrackId, position, duration }
    : null;
}

function updateSpotifyProgress(playerState) {
  const position = Math.max(0, Number(playerState.position) || 0);
  const duration = Math.max(0, Number(playerState.duration) || 0);
  document.getElementById('time-current').textContent = fmtTime(position / 1000);
  document.getElementById('time-total').textContent = fmtTime(duration / 1000);
  document.getElementById('seek-bar').value = duration
    ? Math.min(100, (position / duration) * 100)
    : 0;
  state.isPlaying = !playerState.paused;
  document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
}

// Audio Engine + Web Audio API (Equalizer & Visualizer)
const audio = new Audio();
audio.crossOrigin = 'anonymous';
audio.preload = 'auto';
let currentAudioObjectUrl = '';

function releaseAudioObjectUrl() {
  if (!currentAudioObjectUrl) return;
  URL.revokeObjectURL(currentAudioObjectUrl);
  currentAudioObjectUrl = '';
}

function stopLocalAudio() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  releaseAudioObjectUrl();
}
window.addEventListener('pagehide', releaseAudioObjectUrl);

let audioCtx = null;
let analyser = null;
let eqFilters = [];
let graphConnected = false;

const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [7, 6, 4, 2, 0, 0, 0, 0, 1, 2],
  'bass-bust': [24, 24, 21, 18, 12, 6, 0, -3, -6, -9],
  pop: [-1, 2, 4, 5, 3, 0, -1, 1, 3, 4],
  rock: [5, 4, 2, -1, -2, 1, 3, 4, 5, 5],
  electronic: [6, 5, 2, 0, -2, 2, 1, 4, 6, 6]
};
let eqValues = [...EQ_PRESETS.flat];
let bassBustPreviousEq = null;

function initAudioGraph() {
  if (graphConnected) return;
  try {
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
    graphConnected = true;
  } catch (err) {
    console.warn('Web Audio Graph Fallback aktiv:', err);
  }
}

function applyEqValues(values, preset = null) {
  initAudioGraph();
  eqValues = [...values];
  document.querySelectorAll('#eq-sliders input').forEach((input, index) => {
    input.value = values[index];
    if (eqFilters[index]) eqFilters[index].gain.value = values[index];
  });
  document.querySelectorAll('[data-preset]').forEach(button => {
    const active = button.dataset.preset === preset;
    button.classList.toggle('active', active);
  });
  const bassBustButton = document.getElementById('btn-bass-bust');
  bassBustButton.classList.toggle('active', preset === 'bass-bust');
  bassBustButton.setAttribute('aria-pressed', String(preset === 'bass-bust'));
}

function applyEqPreset(preset) {
  const values = EQ_PRESETS[preset];
  if (values) applyEqValues(values, preset);
}

function toggleBassBust() {
  if (bassBustPreviousEq) {
    const previousEq = bassBustPreviousEq;
    bassBustPreviousEq = null;
    const matchingPreset = Object.keys(EQ_PRESETS).find(preset =>
      preset !== 'bass-bust' && EQ_PRESETS[preset].every((value, index) => value === previousEq[index])
    );
    applyEqValues(previousEq, matchingPreset || null);
    return;
  }

  bassBustPreviousEq = [...eqValues];
  applyEqPreset('bass-bust');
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
    req.onsuccess = () => {
      db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Die Bibliothek ist noch in einem anderen Tab geöffnet. Schließe ältere SpotyJam-Tabs und lade neu.'));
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

function dbDelete(store, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(id);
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

function showCloudGate(message = '', isError = false) {
  const gate = document.getElementById('cloud-auth-gate');
  const status = document.getElementById('cloud-auth-status');
  gate.hidden = false;
  document.getElementById('app-shell').hidden = true;
  document.getElementById('player-bar').hidden = true;
  status.textContent = message;
  status.dataset.error = isError ? 'true' : 'false';
  document.getElementById('btn-copy-share-link').hidden = true;
  document.getElementById('btn-cloud-signout').hidden = true;
}

function hideCloudGate() {
  document.getElementById('cloud-auth-gate').hidden = true;
  document.getElementById('app-shell').hidden = false;
  document.getElementById('player-bar').hidden = false;
  const authEnabled = cloud?.isConfigured() && cloud.isAuthRequired();
  document.getElementById('btn-copy-share-link').hidden = !authEnabled;
  document.getElementById('btn-cloud-signout').hidden = !authEnabled;
}

function isLocalPreview() {
  return location.protocol === 'file:'
    || ['localhost', '127.0.0.1'].includes(location.hostname)
    || ['8123', '8124'].includes(location.port);
}

function cloudWorkspaceFromRow(row) {
  if (!row || !Array.isArray(row.playlists) || !Array.isArray(row.liked_ids)) {
    throw new Error('Der gemeinsame Cloud-Datensatz hat ein ungültiges Format.');
  }
  validatePlaylists(row.playlists);
  if (row.liked_ids.some(id => typeof id !== 'string')) {
    throw new Error('Die Favoritenliste in der Cloud hat ein ungültiges Format.');
  }
  return { playlists: row.playlists, likedIds: row.liked_ids };
}

function validatePlaylists(playlists) {
  const playlistIds = new Set();
  for (const playlist of playlists) {
    if (!playlist || typeof playlist.id !== 'string' || !playlist.id ||
        typeof playlist.title !== 'string' || !Array.isArray(playlist.tracks) ||
        playlistIds.has(playlist.id)) {
      throw new Error('Eine Playlist in der Cloud ist ungültig oder doppelt vorhanden.');
    }
    playlistIds.add(playlist.id);
    for (const track of playlist.tracks) {
      if (!track || typeof track.id !== 'string' || !track.id || typeof track.title !== 'string' ||
          typeof track.artist !== 'string') {
        throw new Error(`Ein Titel in „${playlist.title}“ ist ungültig.`);
      }
      if (track.fileId && !/^[A-Za-z0-9_-]+$/.test(track.fileId)) {
        throw new Error(`Der Audiodatei-Verweis in „${playlist.title}“ ist ungültig.`);
      }
      if (track.cloudPath &&
          (typeof track.fileId !== 'string' || typeof track.cloudPath !== 'string' ||
           !track.cloudPath.startsWith(`songs/${track.fileId}/`))) {
        throw new Error(`Der Cloud-Audioverweis in „${playlist.title}“ ist ungültig.`);
      }
    }
  }
  return playlists;
}

async function replaceLocalPlaylists(playlists) {
  validatePlaylists(playlists);
  await new Promise((resolve, reject) => {
    const tx = db.transaction('playlists', 'readwrite');
    const store = tx.objectStore('playlists');
    store.clear();
    playlists.forEach(playlist => store.put(playlist));
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Playlist-Speicherung abgebrochen.'));
  });
}

async function saveCloudWorkspace() {
  if (!cloudReady || cloudApplyingRemote) return true;
  pendingCloudSaves++;
  cloudSaveChain = cloudSaveChain.catch(() => {}).then(() => cloud.saveWorkspace({
    playlists: structuredClone(state.playlists),
    likedIds: [...state.likedIds]
  }));
  try {
    const saved = await cloudSaveChain;
    lastCloudUpdatedAt = saved.updated_at || lastCloudUpdatedAt;
    cloudPollErrorShown = false;
    return true;
  } catch (error) {
    showToast(`Cloud-Synchronisierung fehlgeschlagen: ${error.message}`);
    return false;
  } finally {
    pendingCloudSaves--;
  }
}

async function persistPlaylist(playlist) {
  await dbPut('playlists', playlist);
  await saveCloudWorkspace();
}

async function uploadLocalAudioToCloud() {
  for (const playlist of state.playlists) {
    let updated = false;
    for (const track of playlist.tracks) {
      if (!track.fileId || track.cloudPath) continue;
      const fileRecord = await dbGet('files', track.fileId);
      if (!fileRecord?.blob) {
        throw new Error(`Die lokale Audiodatei „${track.title}“ fehlt. Sie kann daher nicht in die Cloud kopiert werden.`);
      }
      track.cloudPath = await cloud.uploadAudio(
        track.fileId,
        normalizedAudioBlob(fileRecord.blob, fileRecord.name || `${track.title}.audio`),
        fileRecord.name || `${track.title}.audio`
      );
      updated = true;
    }
    if (updated) await dbPut('playlists', playlist);
  }
}

async function applyRemoteWorkspace(row) {
  const workspace = cloudWorkspaceFromRow(row);
  cloudApplyingRemote = true;
  try {
    const currentTrackId = state.queue[state.queueIndex]?.id;
    await replaceLocalPlaylists(workspace.playlists);
    state.playlists = workspace.playlists;
    state.likedIds = new Set(workspace.likedIds);
    localStorage.setItem('spotyjam_likes', JSON.stringify(workspace.likedIds));
    if (currentTrackId) {
      const owningPlaylist = state.playlists.find(playlist =>
        playlist.tracks.some(track => track.id === currentTrackId)
      );
      if (owningPlaylist) {
        state.queue = owningPlaylist.tracks;
        state.queueIndex = state.queue.findIndex(track => track.id === currentTrackId);
        state.priorityQueueCount = 0;
      } else {
        if (state.spotifySdkActive && spotifyPlayer) {
          await spotifyPlayer.pause()
            .catch(error => showToast(`Spotify konnte nach einer Cloud-Änderung nicht pausiert werden: ${error.message}`));
        }
        stopLocalAudio();
        document.getElementById('spotify-player-dock').hidden = true;
        document.getElementById('spotify-player-frame').src = 'about:blank';
        state.queue = [];
        state.queueIndex = -1;
        state.priorityQueueCount = 0;
        state.isPlaying = false;
        state.spotifyEmbedActive = false;
        state.spotifySdkActive = false;
        document.getElementById('btn-play-pause').textContent = '▶';
        document.getElementById('player-title').textContent = 'Kein Titel ausgewählt';
        document.getElementById('player-artist').textContent = 'Der Titel wurde aus der gemeinsamen Bibliothek entfernt';
        document.getElementById('player-cover').src = 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80';
        document.getElementById('btn-like-current').textContent = '♡';
        document.getElementById('time-current').textContent = '0:00';
        document.getElementById('time-total').textContent = '0:00';
        document.getElementById('seek-bar').value = 0;
      }
    }
    lastCloudUpdatedAt = row.updated_at || lastCloudUpdatedAt;
    renderSidebarPlaylists();
    if (state.currentView.type === 'playlist' &&
        state.playlists.some(playlist => playlist.id === state.currentView.id)) {
      openPlaylist(state.currentView.id);
    } else if (state.currentView.type === 'home') {
      renderHome();
    }
    if (state.queue[state.queueIndex]) updatePlayerUI(state.queue[state.queueIndex]);
    else renderQueuePanel();
  } finally {
    cloudApplyingRemote = false;
  }
}

async function refreshCloudWorkspace() {
  if (!cloudReady || cloudApplyingRemote || pendingCloudSaves > 0) return;
  try {
    const row = await cloud.loadWorkspace();
    if (cloudApplyingRemote || pendingCloudSaves > 0) return;
    if (!row || row.client_id === cloud.clientId) return;
    if (row.updated_at && row.updated_at > lastCloudUpdatedAt) {
      await applyRemoteWorkspace(row);
    }
    cloudPollErrorShown = false;
  } catch (error) {
    if (!cloudPollErrorShown) {
      showToast(`Cloud-Synchronisierung fehlgeschlagen: ${error.message}`);
      cloudPollErrorShown = true;
    }
  }
}

async function initializeCloudWorkspace() {
  if (cloud?.isConfigured() && !cloud.isAuthRequired()) {
    await loadInitialData();
    return true;
  }

  if (!cloud?.isConfigured()) {
    if (!isLocalPreview()) {
      showCloudGate('Cloud-Anmeldung ist auf dieser Website nicht eingerichtet. Prüfe supabase-config.js und veröffentliche cloud-client.js mit.');
      document.getElementById('cloud-login-email').disabled = true;
      document.getElementById('cloud-login-submit').disabled = true;
      return false;
    }
    await loadInitialData();
    return true;
  }

  showCloudGate('Melde dich mit einer eingeladenen E-Mail-Adresse an.');
  await cloud.initialize();
  if (!cloud.currentUser) return false;

  if (!await cloud.isAllowedMember()) {
    await cloud.signOut();
    await disconnectSpotifyAccount();
    showCloudGate('Diese E-Mail-Adresse ist nicht für SpotyJam freigeschaltet.', true);
    return false;
  }

  await openDB();
  const remote = await cloud.loadWorkspace();
  if (remote) {
    const workspace = cloudWorkspaceFromRow(remote);
    await replaceLocalPlaylists(workspace.playlists);
    state.likedIds = new Set(workspace.likedIds);
    localStorage.setItem('spotyjam_likes', JSON.stringify(workspace.likedIds));
    lastCloudUpdatedAt = remote.updated_at || '';
  }

  await loadInitialData();
  await uploadLocalAudioToCloud();
  const saved = await cloud.saveWorkspace({
    playlists: state.playlists,
    likedIds: [...state.likedIds]
  });
  lastCloudUpdatedAt = saved.updated_at || lastCloudUpdatedAt;
  cloudReady = true;
  hideCloudGate();
  cloudPollTimer = setInterval(refreshCloudWorkspace, 15000);
  window.addEventListener('focus', refreshCloudWorkspace);
  return true;
}

async function loadZipLibrary() {
  if (window.JSZip) return window.JSZip;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('ZIP-Bibliothek konnte nicht geladen werden.'));
    document.head.appendChild(script);
  });
  if (!window.JSZip) throw new Error('ZIP-Bibliothek wurde geladen, aber nicht initialisiert.');
  return window.JSZip;
}

async function getTrackAudioBlob(track) {
  const fileRecord = await dbGet('files', track.fileId);
  if (fileRecord?.blob) return fileRecord.blob;
  if (track.cloudPath && cloudReady) {
    const blob = await cloud.downloadAudio(track.cloudPath);
    await dbPut('files', { id: track.fileId, blob, name: track.title });
    return blob;
  }
  throw new Error(`Audiodatei „${track.title}“ fehlt.`);
}

function audioMimeType(blob, fileName) {
  const extension = fileName?.split('.').pop()?.toLowerCase();
  const mimeTypes = {
    aac: 'audio/aac',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    mp2: 'audio/mpeg',
    mp3: 'audio/mpeg',
    mpga: 'audio/mpeg',
    mpeg: 'audio/mpeg',
    oga: 'audio/ogg',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    wav: 'audio/wav',
    wave: 'audio/wav'
  };
  if (mimeTypes[extension]) return mimeTypes[extension];
  const allowedTypes = new Set([
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/flac',
    'audio/ogg',
    'audio/mp4',
    'audio/aac',
    'application/octet-stream'
  ]);
  return allowedTypes.has(blob.type) ? blob.type : 'application/octet-stream';
}

function normalizedAudioBlob(blob, fileName) {
  const type = audioMimeType(blob, fileName);
  return blob.type === type ? blob : new Blob([blob], { type });
}

async function exportLibraryBackup() {
  const JSZip = await loadZipLibrary();
  const zip = new JSZip();
  const fileIds = new Set();
  const audioTypes = {};
  for (const playlist of state.playlists) {
    for (const track of playlist.tracks) {
      if (track.fileId) fileIds.add(track.fileId);
    }
  }

  for (const fileId of fileIds) {
    const track = state.playlists.flatMap(playlist => playlist.tracks)
      .find(item => item.fileId === fileId);
    const blob = await getTrackAudioBlob(track);
    const fileRecord = await dbGet('files', fileId);
    audioTypes[fileId] = audioMimeType(blob, fileRecord?.name);
    zip.file(`audio/${fileId}.bin`, blob);
  }

  zip.file('spotyjam.json', JSON.stringify({
    version: 1,
    playlists: state.playlists,
    likedIds: [...state.likedIds],
    audioTypes
  }));
  const backup = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const url = URL.createObjectURL(backup);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'spotyjam-backup.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showToast('Bibliothekssicherung heruntergeladen.');
}

async function importLibraryBackup(file) {
  const JSZip = await loadZipLibrary();
  const zip = await JSZip.loadAsync(file);
  const stateEntry = zip.file('spotyjam.json');
  if (!stateEntry) throw new Error('In der ZIP-Datei fehlt spotyjam.json.');
  const backup = JSON.parse(await stateEntry.async('string'));
  if (backup.version !== 1 || !Array.isArray(backup.playlists) || !Array.isArray(backup.likedIds)) {
    throw new Error('Die Bibliothekssicherung hat ein unbekanntes Format.');
  }
  if (!confirm('Die aktuelle gemeinsame Bibliothek und Playlist-Reihenfolge durch diese Sicherung ersetzen?')) {
    return;
  }

  const playlists = structuredClone(backup.playlists);
  for (const playlist of playlists) {
    for (const track of playlist.tracks || []) {
      if (!track.fileId) continue;
      delete track.cloudPath;
      const entry = zip.file(`audio/${track.fileId}.bin`);
      if (!entry) throw new Error(`Audiodatei für „${track.title}“ fehlt in der Sicherung.`);
      const audioBytes = await entry.async('uint8array');
      const blob = new Blob([audioBytes], {
        type: backup.audioTypes?.[track.fileId] || 'audio/mpeg'
      });
      await dbPut('files', { id: track.fileId, blob, name: track.title });
      if (cloudReady) {
        track.cloudPath = await cloud.uploadAudio(track.fileId, blob, `${track.title}.audio`);
      }
    }
  }

  await replaceLocalPlaylists(playlists);
  state.playlists = playlists;
  state.likedIds = new Set(backup.likedIds);
  localStorage.setItem('spotyjam_likes', JSON.stringify(backup.likedIds));
  if (cloudReady) await saveCloudWorkspace();
  renderSidebarPlaylists();
  if (state.currentView.type === 'playlist' &&
      state.playlists.some(playlist => playlist.id === state.currentView.id)) {
    openPlaylist(state.currentView.id);
  } else {
    renderHome();
  }
  showToast('Bibliothekssicherung importiert.');
}

// Deine Faschingswagen 2027🥳 Playlist + eigene Lieder
const FASCHINGSWAGEN_ID = '1xU47ZpYpGagDtwGXcA97a';
const FASCHINGSWAGEN_COVER = 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=400&q=80';
const FASCHINGSWAGEN_TRACKS_VERSION = 4;
const FASCHINGSWAGEN_TRACKS = Array.isArray(window.SPOTIFY_TRACKS)
  ? window.SPOTIFY_TRACKS
  : [];

const DEFAULT_PLAYLISTS = [
  {
    id: 'pl-fasching-2027',
    spotifyId: FASCHINGSWAGEN_ID,
    title: 'Faschingswagen 2027🥳',
    description: `Importiert aus Spotify (${FASCHINGSWAGEN_TRACKS.length} Titel) • Originalwiedergabe im Spotify-Player`,
    cover: FASCHINGSWAGEN_TRACKS[0]?.cover || FASCHINGSWAGEN_COVER,
    trackDataVersion: FASCHINGSWAGEN_TRACKS_VERSION,
    tracks: FASCHINGSWAGEN_TRACKS
  },
  {
    id: 'pl-custom',
    title: 'Eigene Lieder',
    description: 'Deine MP3/MPEG-, WAV-, FLAC- und anderen Audiodateien.',
    cover: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=400&q=80',
    tracks: []
  }
];

async function loadInitialData() {
  await openDB();
  let saved = await dbGetAll('playlists');
  if (!saved || saved.length === 0) {
    for (const pl of DEFAULT_PLAYLISTS) await dbPut('playlists', pl);
    saved = structuredClone(DEFAULT_PLAYLISTS);
  }

  const savedSpotifyPlaylist = saved.find(p => p.spotifyId === FASCHINGSWAGEN_ID);
  if (savedSpotifyPlaylist) {
    if (FASCHINGSWAGEN_TRACKS.length &&
        (savedSpotifyPlaylist.trackDataVersion !== FASCHINGSWAGEN_TRACKS_VERSION ||
         (savedSpotifyPlaylist.tracks || []).length < FASCHINGSWAGEN_TRACKS.length)) {
      const currentTracks = savedSpotifyPlaylist.tracks || [];
      const preservedTracks = currentTracks.filter(track =>
        track.fileId || track.id?.startsWith('man-')
      );
      savedSpotifyPlaylist.title = 'Faschingswagen 2027🥳';
      savedSpotifyPlaylist.cover = FASCHINGSWAGEN_TRACKS[0].cover;
      savedSpotifyPlaylist.tracks = [...FASCHINGSWAGEN_TRACKS, ...preservedTracks];
      savedSpotifyPlaylist.trackDataVersion = FASCHINGSWAGEN_TRACKS_VERSION;
      savedSpotifyPlaylist.description = `Importiert aus Spotify (${FASCHINGSWAGEN_TRACKS.length} Titel) • Originalwiedergabe im Spotify-Player`;
      await dbPut('playlists', savedSpotifyPlaylist);
    }
  }

  state.playlists = saved;
}

// Format seconds -> M:SS
function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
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
  setTimeout(() => el.remove(), 3200);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function safeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function updateSpotifyConnectButton(status = '') {
  const button = document.getElementById('btn-spotify-connect');
  if (!button) return;
  const connected = Boolean(spotifyAccessToken || sessionStorage.getItem('spotify_refresh_token'));
  button.classList.toggle('connected', connected);
  button.textContent = status || (connected ? 'Spotify verbunden ✓' : 'Spotify verbinden');
  const accountLabel = spotifyConnectedAccount
    ? `${spotifyConnectedAccount.displayName}${spotifyConnectedAccount.product ? ` (${spotifyConnectedAccount.product === 'premium' ? 'Premium' : spotifyConnectedAccount.product})` : ''}`
    : '';
  button.title = connected
    ? `${accountLabel ? `Verbunden als ${accountLabel}. ` : ''}Klicken, um das Spotify-Konto abzumelden`
    : 'Mit deinem Spotify-Konto verbinden';
}

function spotifyAccountDescription() {
  if (!spotifyConnectedAccount) return '';
  const plan = spotifyConnectedAccount.product
    ? ` (${spotifyConnectedAccount.product === 'premium' ? 'Premium' : spotifyConnectedAccount.product})`
    : '';
  return ` Verbundenes Spotify-Konto: ${spotifyConnectedAccount.displayName}${plan}.`;
}

async function loadSpotifyAccount() {
  try {
    const profile = await spotifyApiRequest('/me');
    spotifyConnectedAccount = {
      displayName: profile.display_name || profile.id || 'Spotify-Konto',
      product: profile.product || ''
    };
    updateSpotifyConnectButton();
    if (spotifyConnectedAccount.product &&
        spotifyConnectedAccount.product.toLowerCase() !== 'premium') {
      showToast(
        `Das verbundene Konto „${spotifyConnectedAccount.displayName}“ ist laut Spotify nicht Premium.`
      );
    }
    return spotifyConnectedAccount;
  } catch (error) {
    spotifyConnectedAccount = null;
    updateSpotifyConnectButton();
    showToast(`Spotify-Konto konnte nicht überprüft werden: ${error.message}`);
    return null;
  }
}

function randomVerifier(length = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, byte => chars[byte % chars.length]).join('');
}

async function createCodeChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function requestSpotifyToken(params) {
  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: SPOTIFY_CLIENT_ID })
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error_description || result.error || 'Spotify-Anmeldung fehlgeschlagen.');
  }
  if (typeof result.access_token !== 'string' || !Number.isFinite(result.expires_in)) {
    throw new Error('Spotify hat eine ungültige Token-Antwort zurückgegeben. Bitte erneut anmelden.');
  }
  spotifyAccessToken = result.access_token;
  spotifyAccessTokenExpiresAt = Date.now() + result.expires_in * 1000;
  if (result.refresh_token) {
    sessionStorage.setItem('spotify_refresh_token', result.refresh_token);
  } else if (params.grant_type === 'authorization_code') {
    sessionStorage.removeItem('spotify_refresh_token');
  }
  updateSpotifyConnectButton();
  return spotifyAccessToken;
}

async function getSpotifyAccessToken(forceRefresh = false) {
  if (!forceRefresh && spotifyAccessToken && Date.now() < spotifyAccessTokenExpiresAt - 60000) {
    return spotifyAccessToken;
  }
  const refreshToken = sessionStorage.getItem('spotify_refresh_token');
  if (!refreshToken) throw new Error('Bitte verbinde zuerst dein Spotify-Konto.');
  return requestSpotifyToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  });
}

async function spotifyApiRequest(path, { method = 'GET', body } = {}, retry = true) {
  const token = await getSpotifyAccessToken();
  const response = await fetch(`https://api.spotify.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (response.status === 401 && retry) {
    await getSpotifyAccessToken(true);
    return spotifyApiRequest(path, { method, body }, false);
  }
  if (!response.ok) {
    const responseText = await response.text();
    let details = {};
    try {
      details = responseText ? JSON.parse(responseText) : {};
    } catch {
      details = {};
    }
    const apiError = details?.error;
    const message = (typeof apiError === 'string' ? apiError : apiError?.message) ||
      details?.error_description || details?.message || responseText.slice(0, 240).trim();
    const reason = typeof apiError === 'object' ? apiError?.reason : '';
    const traceId = response.headers.get('spotify-trace-id');
    const statusMessage = message ||
      (response.status === 403
        ? 'Spotify hat den Wiedergabebefehl abgelehnt. Prüfe das Premium-Konto, die Freigabe des Nutzers in den Spotify-App-Einstellungen und melde SpotyJam danach erneut an.'
        : 'Keine Fehlerdetails von Spotify erhalten.');
    throw new Error(
      `Spotify API meldet HTTP ${response.status}${reason ? ` (${reason})` : ''}: ${statusMessage}` +
      `${traceId ? ` [Spotify-Trace: ${traceId}]` : ''}`
    );
  }
  return response.status === 204 ? null : response.json();
}

async function loadSpotifyPlaybackSDK() {
  if (window.Spotify?.Player) return;
  if (spotifySdkLoadPromise) return spotifySdkLoadPromise;
  spotifySdkLoadPromise = new Promise((resolve, reject) => {
    const fail = message => {
      clearTimeout(timer);
      spotifySdkLoadPromise = null;
      reject(new Error(message));
    };
    const timer = setTimeout(() => {
      fail('Zeitüberschreitung beim Laden des Spotify Player SDK.');
    }, 15000);
    window.onSpotifyWebPlaybackSDKReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://sdk.scdn.co/spotify-player.js';
    script.onerror = () => fail('Spotify Player SDK konnte nicht geladen werden.');
    document.head.appendChild(script);
  });
  return spotifySdkLoadPromise;
}

async function initializeSpotifyPlayer() {
  if (spotifyPlayer) return;
  await loadSpotifyPlaybackSDK();
  spotifyPlayer = new window.Spotify.Player({
    name: 'SpotyJam Web Player',
    getOAuthToken: callback => {
      getSpotifyAccessToken().then(callback).catch(error => {
        updateSpotifyConnectButton('Spotify-Anmeldung abgelaufen');
        showToast(error.message);
      });
    },
    volume: state.muted ? 0 : state.volume
  });

  spotifyPlayer.addListener('ready', ({ device_id: deviceId }) => {
    spotifyDeviceId = deviceId;
    updateSpotifyConnectButton('Spotify bereit ✓');
    const accountLabel = spotifyConnectedAccount
      ? ` als ${spotifyAccountDescription().replace(/^ Verbundenes Spotify-Konto: /, '').replace(/\.$/, '')}`
      : '';
    showToast(`Spotify ist verbunden${accountLabel}. Du kannst jetzt vollständige Titel abspielen.`);
    if (spotifyQueueMonitorId) clearInterval(spotifyQueueMonitorId);
    spotifyQueueMonitorId = setInterval(() => {
      if (!state.spotifySdkActive || !spotifyPlayer || spotifyQueueMonitorBusy) return;
      spotifyQueueMonitorBusy = true;
      spotifyPlayer.getCurrentState()
        .then(playerState => {
          if (playerState) {
            spotifyQueueMonitorErrorShown = false;
            updateSpotifyProgress(playerState);
            advanceSpotifyQueueIfEnded(playerState);
          }
        })
        .catch(error => {
          if (!spotifyQueueMonitorErrorShown) {
            spotifyQueueMonitorErrorShown = true;
            showToast(`Spotify-Wiedergabe konnte nicht aktualisiert werden: ${error.message}`);
          }
        })
        .finally(() => {
          spotifyQueueMonitorBusy = false;
        });
    }, 1000);
  });
  spotifyPlayer.addListener('not_ready', () => {
    spotifyDeviceId = '';
    updateSpotifyConnectButton('Spotify getrennt');
  });
  spotifyPlayer.addListener('player_state_changed', playerState => {
    if (!playerState) return;
    if (audio.src && !state.spotifySdkActive) return;
    state.spotifySdkActive = true;
    state.spotifyEmbedActive = false;
    state.isPlaying = !playerState.paused;
    const currentTrack = playerState.track_window.current_track;
    let queueIndex = state.queueIndex;
    if (state.queue[queueIndex]?.spotifyTrackId !== currentTrack.id) {
      queueIndex = state.queue.findIndex(track => track.spotifyTrackId === currentTrack.id);
    }
    if (queueIndex >= 0) state.queueIndex = queueIndex;
    if (spotifyCurrentTrackId !== currentTrack.id) {
      spotifyCurrentTrackId = currentTrack.id;
    }
    const queueTrack = queueIndex >= 0 ? state.queue[queueIndex] : null;
    updatePlayerUI(queueTrack || {
      id: `sp-${currentTrack.id}`,
      spotifyTrackId: currentTrack.id,
      title: currentTrack.name,
      artist: (currentTrack.artists || []).map(artist => artist.name).join(', '),
      cover: currentTrack.album?.images?.[0]?.url || ''
    });
    updateSpotifyProgress(playerState);
    advanceSpotifyQueueIfEnded(playerState);
  });
  for (const event of ['initialization_error', 'authentication_error', 'account_error', 'playback_error']) {
    spotifyPlayer.addListener(event, ({ message }) => {
      showToast(`Spotify Player: ${message}`);
      if (event === 'authentication_error' || event === 'account_error') {
        updateSpotifyConnectButton('Spotify-Konto prüfen');
      }
    });
  }

  const connected = await spotifyPlayer.connect();
  if (!connected) throw new Error('Spotify Player konnte keine Verbindung herstellen.');
}

async function startSpotifyLogin() {
  if (location.hostname !== '127.0.0.1' && location.protocol !== 'https:') {
    throw new Error('Spotify-Anmeldung über WLAN oder von draußen benötigt eine HTTPS-Adresse mit Redirect-URI im Spotify-Dashboard.');
  }
  const registeredRedirect = new URL(SPOTIFY_REDIRECT_URI);
  const appBasePath = new URL('.', registeredRedirect).pathname;
  if (location.origin !== registeredRedirect.origin ||
      ![appBasePath, registeredRedirect.pathname].includes(location.pathname)) {
    throw new Error(`Trage exakt ${SPOTIFY_REDIRECT_URI} unter Spotify Developer Dashboard → Settings → Redirect URIs ein.`);
  }
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    throw new Error('Bitte SpotyJam über http://127.0.0.1:8123/index.html öffnen.');
  }
  if (spotifyQueueMonitorId) clearInterval(spotifyQueueMonitorId);
  spotifyQueueMonitorId = null;
  spotifyPlayer?.disconnect();
  spotifyPlayer = null;
  spotifyDeviceId = '';
  sessionStorage.removeItem('spotify_refresh_token');
  spotifyAccessToken = '';
  spotifyAccessTokenExpiresAt = 0;
  spotifyConnectedAccount = null;
  spotifyCurrentTrackId = '';
  spotifyManualQueue = false;
  spotifyAdvanceLocked = false;
  spotifyLastObservedState = null;
  state.spotifySdkActive = false;
  updateSpotifyConnectButton();
  const verifier = randomVerifier();
  const challenge = await createCodeChallenge(verifier);
  const oauthState = randomVerifier(32);
  sessionStorage.setItem('spotify_code_verifier', verifier);
  sessionStorage.setItem('spotify_oauth_state', oauthState);
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: 'code',
    redirect_uri: SPOTIFY_REDIRECT_URI,
    scope: SPOTIFY_SCOPES,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state: oauthState
  });
  location.assign(`https://accounts.spotify.com/authorize?${params}`);
}

async function handleSpotifyAuthCallback() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const oauthError = params.get('error');
  if (!code && !oauthError) return false;
  const receivedState = params.get('state');
  const expectedState = sessionStorage.getItem('spotify_oauth_state');
  const verifier = sessionStorage.getItem('spotify_code_verifier');
  sessionStorage.removeItem('spotify_oauth_state');
  sessionStorage.removeItem('spotify_code_verifier');
  history.replaceState(null, '', `${location.pathname}${location.hash}`);
  if (oauthError) throw new Error(`Spotify-Anmeldung abgelehnt: ${oauthError}`);
  if (!receivedState || receivedState !== expectedState || !verifier) {
    throw new Error('Spotify-Anmeldung abgebrochen: Sicherheitsprüfung fehlgeschlagen. Bitte erneut verbinden.');
  }
  await requestSpotifyToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    code_verifier: verifier
  });
  await loadSpotifyAccount();
  await initializeSpotifyPlayer();
  return true;
}

async function restoreSpotifySession() {
  updateSpotifyConnectButton();
  if (!sessionStorage.getItem('spotify_refresh_token')) return;
  try {
    await getSpotifyAccessToken(true);
    await loadSpotifyAccount();
    await initializeSpotifyPlayer();
  } catch (error) {
    sessionStorage.removeItem('spotify_refresh_token');
    spotifyAccessToken = '';
    updateSpotifyConnectButton();
    showToast(`Spotify konnte nicht verbunden werden: ${error.message}`);
  }
}

async function disconnectSpotifyAccount() {
  if (spotifyQueueMonitorId) clearInterval(spotifyQueueMonitorId);
  spotifyQueueMonitorId = null;
  spotifyPlayer?.disconnect();
  spotifyPlayer = null;
  spotifyDeviceId = '';
  spotifyAccessToken = '';
  spotifyAccessTokenExpiresAt = 0;
  spotifyConnectedAccount = null;
  sessionStorage.removeItem('spotify_refresh_token');
  state.spotifySdkActive = false;
  spotifyCurrentTrackId = '';
  spotifyManualQueue = false;
  spotifyAdvanceLocked = false;
  spotifyLastObservedState = null;
  state.isPlaying = false;
  document.getElementById('spotify-player-dock').hidden = true;
  document.getElementById('spotify-player-frame').src = 'about:blank';
  updateSpotifyConnectButton();
  showToast('Spotify-Konto abgemeldet.');
}

async function playSpotifyOnDevice({ trackId, playlistId }) {
  if (!spotifyDeviceId) throw new Error('Spotify Player wird noch gestartet. Bitte gleich erneut versuchen.');
  if (spotifyPlayer?.activateElement) await spotifyPlayer.activateElement();
  await spotifyApiRequest(`/me/player/play?device_id=${encodeURIComponent(spotifyDeviceId)}`, {
    method: 'PUT',
    body: trackId
      ? { uris: [`spotify:track:${trackId}`] }
      : { context_uri: `spotify:playlist:${playlistId}` }
  });
}

// Playback Logic
let playRequestCounter = 0;

function findBundledSpotifyTrack(track) {
  const normalize = value => String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  const title = normalize(track?.title);
  if (!title) return null;
  const artist = normalize(track?.artist);
  return FASCHINGSWAGEN_TRACKS.find(candidate =>
    normalize(candidate.title) === title &&
    (!artist || normalize(candidate.artist) === artist)
  ) || null;
}

function showSpotifyEmbed(track, playlistId) {
  const dock = document.getElementById('spotify-player-dock');
  const frame = document.getElementById('spotify-player-frame');
  const label = document.getElementById('spotify-player-label');
  const openLink = document.getElementById('spotify-open-link');
  const matchedTrack = /^[a-zA-Z0-9]{22}$/.test(track?.spotifyTrackId || '')
    ? track
    : findBundledSpotifyTrack(track);
  const trackId = matchedTrack?.spotifyTrackId;
  const isTrack = /^[a-zA-Z0-9]{22}$/.test(trackId || '');
  const resolvedPlaylistId = /^[a-zA-Z0-9]{22}$/.test(playlistId || '')
    ? playlistId
    : matchedTrack ? FASCHINGSWAGEN_ID : '';
  const isPlaylist = /^[a-zA-Z0-9]{22}$/.test(resolvedPlaylistId);

  if (!isTrack && !isPlaylist) {
    showToast('Für diesen Titel wurde keine Spotify-Zuordnung gefunden.');
    return false;
  }

  dock.classList.toggle('playlist', !isTrack);
  label.textContent = isTrack
    ? `Originaltitel: ${track?.title || matchedTrack.title} – Steuerung im Spotify-Player`
    : 'Originalwiedergabe – wähle den Titel im offiziellen Spotify-Player';
  frame.title = isTrack ? `Spotify: ${track?.title || matchedTrack.title}` : 'Spotify-Playlist-Player';
  frame.src = isTrack
    ? `https://open.spotify.com/embed/track/${trackId}?utm_source=generator&theme=0`
    : `https://open.spotify.com/embed/playlist/${resolvedPlaylistId}?utm_source=generator&theme=0`;
  openLink.href = isTrack
    ? `https://open.spotify.com/track/${trackId}`
    : `https://open.spotify.com/playlist/${resolvedPlaylistId}`;
  openLink.textContent = isTrack
    ? 'Titel bei Spotify öffnen ↗'
    : 'Playlist bei Spotify öffnen ↗';
  dock.hidden = false;
  dock.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  return true;
}

function playSpotifyPlaylist(playlist) {
  state.queue = playlist.tracks || [];
  state.queueIndex = state.queue.length ? 0 : -1;
  state.priorityQueueCount = 0;
  spotifyManualQueue = false;
  spotifyAdvanceLocked = false;
  spotifyLastObservedState = null;
  if (sessionStorage.getItem('spotify_refresh_token')) {
    if (state.queue.length) {
      spotifyManualQueue = state.queue.length > 1;
      state.spotifySdkActive = false;
      playTrack(state.queue[0], state.queue, 0);
      return;
    }
    spotifyManualQueue = false;
    stopLocalAudio();
    playSpotifyOnDevice({ playlistId: playlist.spotifyId })
      .then(() => {
        stopLocalAudio();
        document.getElementById('spotify-player-dock').hidden = true;
        document.getElementById('spotify-player-frame').src = 'about:blank';
        state.spotifyEmbedActive = false;
        state.spotifySdkActive = true;
        state.isPlaying = true;
        updateSpotifyConnectButton('Spotify bereit ✓');
        showToast('Playlist wird über Spotify abgespielt.');
      })
      .catch(error => showToast(`Spotify-Wiedergabe fehlgeschlagen: ${error.message}${spotifyAccountDescription()}`));
  } else {
    if (!showSpotifyEmbed(null, playlist.spotifyId)) return;
    stopLocalAudio();
    state.spotifyEmbedActive = true;
    state.spotifySdkActive = false;
    state.isPlaying = false;
  }
  document.getElementById('player-cover').src = safeImageUrl(playlist.cover)
    || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80';
  document.getElementById('player-title').textContent = playlist.title;
  document.getElementById('player-artist').textContent = sessionStorage.getItem('spotify_refresh_token')
    ? 'Wiedergabe über Spotify Premium'
    : 'Vorschau – verbinde Spotify Premium für den ganzen Titel';
  document.getElementById('btn-play-pause').textContent = '▶';
  document.getElementById('time-current').textContent = '0:00';
  document.getElementById('time-total').textContent = '0:00';
  document.getElementById('seek-bar').value = 0;
  if (!sessionStorage.getItem('spotify_refresh_token')) {
    showToast('Verbinde oben dein Spotify Premium-Konto für vollständige Wiedergabe.');
  }
}

async function playTrack(track, queue = null, index = 0, fromJam = false) {
  if (queue) {
    const continuingQueue = queue === state.queue;
    state.queue = queue;
    state.queueIndex = index;
    if (!continuingQueue) state.priorityQueueCount = 0;
    spotifyManualQueue = state.queue.length > 1;
  }
  if (!track) return;

  const reqId = ++playRequestCounter;
  let src;

  if (track.fileId) {
    let fileRec;
    try {
      fileRec = await dbGet('files', track.fileId);
    } catch (error) {
      showToast(`Lokale Audiodatei konnte nicht gelesen werden: ${error.message}`);
      return;
    }
    if (reqId !== playRequestCounter) return;
    let fileBlob = fileRec?.blob;
    if (!fileBlob && track.cloudPath && cloudReady) {
      try {
        fileBlob = await cloud.downloadAudio(track.cloudPath);
        await dbPut('files', {
          id: track.fileId,
          blob: fileBlob,
          name: fileRec?.name || track.title
        });
      } catch (error) {
        showToast(`Cloud-Audiodatei konnte nicht geladen werden: ${error.message}`);
        return;
      }
      if (reqId !== playRequestCounter) return;
    }
    if (!fileBlob) {
      showToast(`Die Audiodatei für „${track.title}“ wurde nicht gefunden.`);
      return;
    }
    if (state.spotifySdkActive && spotifyPlayer) {
      try {
        await spotifyPlayer.pause();
      } catch (error) {
        showToast(`Spotify konnte nicht pausiert werden: ${error.message}`);
        return;
      }
    }
    try {
      src = URL.createObjectURL(fileBlob);
    } catch (error) {
      showToast(`Audiodatei konnte nicht vorbereitet werden: ${error.message}`);
      return;
    }
  } else {
    const matchedTrack = /^[a-zA-Z0-9]{22}$/.test(track.spotifyTrackId || '')
      ? track
      : findBundledSpotifyTrack(track);
    if (sessionStorage.getItem('spotify_refresh_token') && matchedTrack?.spotifyTrackId) {
      try {
        stopLocalAudio();
        await playSpotifyOnDevice({ trackId: matchedTrack.spotifyTrackId });
        if (reqId !== playRequestCounter) return;
        stopLocalAudio();
        document.getElementById('spotify-player-dock').hidden = true;
        document.getElementById('spotify-player-frame').src = 'about:blank';
        state.spotifyEmbedActive = false;
        state.spotifySdkActive = true;
        state.isPlaying = true;
        updatePlayerUI(track);
        document.getElementById('time-current').textContent = '0:00';
        document.getElementById('time-total').textContent = '0:00';
        document.getElementById('seek-bar').value = 0;
        return;
      } catch (error) {
        state.isPlaying = false;
        state.spotifySdkActive = false;
        updatePlayerUI(track);
        document.getElementById('player-artist').textContent =
          `${track.artist} · Spotify-Wiedergabe fehlgeschlagen`;
        showToast(`Spotify-Wiedergabe fehlgeschlagen: ${error.message}${spotifyAccountDescription()}`);
        return;
      }
    }

    const playlistId = track.spotifyPlaylistId || track.pl?.spotifyId || state.playlists.find(pl =>
      pl.tracks.some(playlistTrack => playlistTrack.id === track.id)
    )?.spotifyId;
    const embedShown = showSpotifyEmbed(track, playlistId);
    if (!embedShown) return;

    stopLocalAudio();
    state.spotifyEmbedActive = true;
    state.spotifySdkActive = false;
    state.isPlaying = false;
    updatePlayerUI(track);
    document.getElementById('time-current').textContent = '0:00';
    document.getElementById('time-total').textContent = '0:00';
    document.getElementById('seek-bar').value = 0;
    showToast('Spotify-Vorschau geladen. Verbinde dein Premium-Konto für vollständige Wiedergabe.');
    return;
  }

  document.getElementById('spotify-player-dock').hidden = true;
  document.getElementById('spotify-player-frame').src = 'about:blank';
  state.spotifyEmbedActive = false;
  state.spotifySdkActive = false;
  audio.crossOrigin = 'anonymous';
  initAudioGraph();
  if (audioCtx && audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(error => {
      showToast(`Audioeffekte konnten nicht aktiviert werden: ${error.message}`);
    });
  }
  if (reqId !== playRequestCounter) {
    URL.revokeObjectURL(src);
    return;
  }

  audio.pause();
  releaseAudioObjectUrl();
  currentAudioObjectUrl = src;
  audio.src = src;
  audio.currentTime = 0;
  audio.volume = state.muted ? 0 : state.volume;

  try {
    await audio.play();
    if (reqId !== playRequestCounter) return;
    state.isPlaying = true;
  } catch (err) {
    state.isPlaying = false;
    stopLocalAudio();
    showToast(`„${track.title}“ konnte nicht abgespielt werden: ${err.message}`);
    updatePlayerUI(track);
    return;
  }

  updatePlayerUI(track);

  // Active Row hervorheben
  if (state.currentView.type === 'playlist') {
    const currentTrackId = state.queue[state.queueIndex]?.id;
    const playlist = state.playlists.find(item => item.id === state.currentView.id);
    document.querySelectorAll('.track-row').forEach((row, index) => {
      row.classList.toggle('playing', playlist?.tracks[index]?.id === currentTrackId);
    });
  }

  if (!fromJam && state.jam.active) {
    broadcastJam({
      type: 'SYNC_PLAY',
      track,
      queue: state.queue,
      queueIndex: state.queueIndex,
      priorityQueueCount: state.priorityQueueCount,
      time: 0
    });
  }
}

function addTrackToQueue(track) {
  if (state.spotifyEmbedActive) {
    showToast('Die Spotify-Vorschau unterstützt keine App-Warteschlange. Verbinde Spotify Premium für die Wiedergabe.');
    return;
  }
  if (!track) return;

  state.queue = state.queue.slice();
  const insertAt = state.queueIndex + 1;
  state.queue.splice(insertAt, 0, track);
  state.priorityQueueCount++;
  spotifyManualQueue = state.queue.length > 1;
  renderQueuePanel();
  renderJamPanel();
  broadcastJam({
    type: 'SYNC_QUEUE',
    queue: state.queue,
    queueIndex: state.queueIndex,
    priorityQueueCount: state.priorityQueueCount
  });
  showToast(`„${track.title}“ wird als Nächstes abgespielt.`);
}

async function togglePlayPause(fromJam = false) {
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere die Wiedergabe im Spotify-Player.');
    return;
  }
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.togglePlay().catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    return;
  }
  if (!audio.src) {
    if (state.queue.length && state.queueIndex + 1 < state.queue.length) {
      playNext();
      return;
    }
    const defaultPl = state.playlists[0];
    if (defaultPl?.tracks.length) playTrack(defaultPl.tracks[0], defaultPl.tracks, 0);
    return;
  }
  if (audio.paused) {
    try {
      await audio.play();
      state.isPlaying = true;
    } catch (error) {
      state.isPlaying = false;
      showToast(`Wiedergabe konnte nicht gestartet werden: ${error.message}`);
    }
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
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere den Titelwechsel im Spotify-Player.');
    return;
  }
  if (!state.queue.length) return;
  if (state.repeat === 'one') {
    if (state.spotifySdkActive && spotifyPlayer) {
      spotifyPlayer.seek(0)
        .then(() => spotifyPlayer.resume())
        .catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    } else {
      audio.currentTime = 0;
      audio.play().catch(error => showToast(`Wiedergabe konnte nicht fortgesetzt werden: ${error.message}`));
    }
    return;
  }
  let nextIdx;
  if (state.priorityQueueCount > 0 && state.queueIndex + 1 < state.queue.length) {
    nextIdx = state.queueIndex + 1;
    state.priorityQueueCount--;
  } else {
    nextIdx = state.shuffle
      ? Math.floor(Math.random() * state.queue.length)
      : state.queueIndex + 1;
  }

  if (nextIdx >= state.queue.length) {
    if (state.repeat === 'all') nextIdx = 0;
    else {
      state.isPlaying = false;
      if (!state.spotifySdkActive) stopLocalAudio();
      document.getElementById('btn-play-pause').textContent = '▶';
      return;
    }
  }
  state.queueIndex = nextIdx;
  playTrack(state.queue[nextIdx], state.queue, nextIdx);
}

function playPrev() {
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere den Titelwechsel im Spotify-Player.');
    return;
  }
  if (!state.queue.length) return;
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.getCurrentState().then(playerState => {
      if (playerState?.position > 3000) {
        return spotifyPlayer.seek(0);
      }
      let prevIdx = state.queueIndex - 1;
      if (prevIdx < 0) prevIdx = state.queue.length - 1;
      state.queueIndex = prevIdx;
      return playTrack(state.queue[prevIdx], state.queue, prevIdx);
    }).catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    return;
  }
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
  if (dur > 0 && isFinite(dur)) {
    document.getElementById('seek-bar').value = (cur / dur) * 100;
  }
});

function updatePlayerUI(track) {
  const coverUrl = safeImageUrl(track.cover) || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80';
  document.getElementById('player-cover').src = coverUrl;
  document.getElementById('player-title').textContent = track.title;
  document.getElementById('player-artist').textContent = track.artist;
  document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
  document.getElementById('fs-cover').src = coverUrl;
  document.getElementById('fs-title').textContent = track.title;
  document.getElementById('fs-artist').textContent = track.artist;
  const likeBtn = document.getElementById('btn-like-current');
  likeBtn.textContent = state.likedIds.has(track.id) ? '♥' : '♡';
  likeBtn.style.color = state.likedIds.has(track.id) ? '#1db954' : '';
  renderQueuePanel();
}

async function deleteAudioIfUnused(track) {
  if (!track?.fileId) return;
  const isReferenced = state.playlists.some(playlist =>
    playlist.tracks.some(item => item.fileId === track.fileId)
  );
  if (isReferenced) return;

  await dbDelete('files', track.fileId);
  if (track.cloudPath && cloudReady) {
    try {
      await cloud.deleteAudio(track.cloudPath);
    } catch (error) {
      showToast(`Cloud-Datei konnte nicht gelöscht werden: ${error.message}`);
    }
  }
}

// Einzelnes Lied aus einer Playlist löschen
async function removeTrackFromPlaylist(playlistId, trackIndex) {
  const pl = state.playlists.find(p => p.id === playlistId);
  if (!pl || trackIndex < 0 || trackIndex >= pl.tracks.length) return;

  const removed = pl.tracks[trackIndex];
  const oldQueueIndex = state.queueIndex;
  const queueIndices = [];
  state.queue.forEach((track, index) => {
    if (track.id === removed.id) queueIndices.push(index);
  });
  const removedPriorityCount = queueIndices.filter(index =>
    index > oldQueueIndex && index <= oldQueueIndex + state.priorityQueueCount
  ).length;
  const removedCurrentTrack = state.queue[oldQueueIndex]?.id === removed.id;
  const removedBeforeCurrent = queueIndices.filter(index => index < oldQueueIndex).length;
  const nextPriorityWillPlay = removedCurrentTrack && state.queue
    .slice(oldQueueIndex + 1, oldQueueIndex + 1 + state.priorityQueueCount)
    .some(track => track.id !== removed.id);
  pl.tracks.splice(trackIndex, 1);
  await deleteAudioIfUnused(removed);
  await persistPlaylist(pl);

  // Auch aus aktiver Warteschlange entfernen, falls vorhanden
  if (queueIndices.length) {
    state.queue = state.queue.filter(track => track.id !== removed.id);
    if (removedCurrentTrack) {
      state.priorityQueueCount = Math.max(
        0,
        state.priorityQueueCount - removedPriorityCount - Number(nextPriorityWillPlay)
      );
      if (state.queue.length > 0) {
        state.queueIndex = Math.min(oldQueueIndex - removedBeforeCurrent, state.queue.length - 1);
        playTrack(state.queue[state.queueIndex], state.queue, state.queueIndex);
      } else {
        audio.pause();
        stopLocalAudio();
        state.isPlaying = false;
        state.queueIndex = -1;
        state.priorityQueueCount = 0;
        document.getElementById('btn-play-pause').textContent = '▶';
        document.getElementById('player-title').textContent = 'Kein Titel ausgewählt';
        document.getElementById('player-artist').textContent = 'Wähle ein Lied aus';
        document.getElementById('time-current').textContent = '0:00';
        document.getElementById('time-total').textContent = '0:00';
        document.getElementById('seek-bar').value = 0;
      }
    } else {
      state.queueIndex = oldQueueIndex - removedBeforeCurrent;
      state.priorityQueueCount = Math.max(0, state.priorityQueueCount - removedPriorityCount);
    }
    renderQueuePanel();
  }

  renderSidebarPlaylists();
  if (state.currentView.type === 'playlist' && state.currentView.id === playlistId) {
    openPlaylist(playlistId);
  }
  showToast(`„${removed.title}“ aus der Playlist gelöscht`);
}

async function moveTrackInPlaylist(playlistId, trackIndex, targetIndex) {
  const playlist = state.playlists.find(item => item.id === playlistId);
  if (!playlist || trackIndex < 0 || targetIndex < 0 ||
      trackIndex >= playlist.tracks.length || targetIndex >= playlist.tracks.length ||
      trackIndex === targetIndex) return;

  const currentTrackId = state.queue === playlist.tracks
    ? state.queue[state.queueIndex]?.id
    : null;
  const [track] = playlist.tracks.splice(trackIndex, 1);
  playlist.tracks.splice(targetIndex, 0, track);
  if (currentTrackId) {
    state.queueIndex = playlist.tracks.findIndex(item => item.id === currentTrackId);
  }
  await persistPlaylist(playlist);
  renderSidebarPlaylists();
  if (state.currentView.type === 'playlist' && state.currentView.id === playlistId) {
    openPlaylist(playlistId);
  }
}

// Ganze Playlist löschen
async function deletePlaylist(playlistId) {
  const pl = state.playlists.find(p => p.id === playlistId);
  if (!pl) return;

  if (!confirm(`Möchtest du die Playlist „${pl.title}“ (${pl.tracks.length} Titel) wirklich komplett löschen?`)) {
    return;
  }

  state.playlists = state.playlists.filter(p => p.id !== playlistId);
  await dbDelete('playlists', playlistId);
  for (const track of pl.tracks) await deleteAudioIfUnused(track);
  await saveCloudWorkspace();

  renderSidebarPlaylists();
  if (state.currentView.type === 'playlist' && state.currentView.id === playlistId) {
    renderHome();
  } else if (state.currentView.type === 'home') {
    renderHome();
  }
  showToast(`Playlist „${pl.title}“ gelöscht`);
}

// Upload Own Songs (Eigene Lieder)
let uploadTargetPlaylistId = 'pl-custom';

document.getElementById('btn-upload-songs').addEventListener('click', () => {
  const customPl = state.playlists.find(p => p.id === 'pl-custom') || state.playlists[0];
  uploadTargetPlaylistId = customPl ? customPl.id : null;
  document.getElementById('file-upload-input').click();
});

document.getElementById('file-upload-input').addEventListener('change', async (e) => {
  const selectedFiles = Array.from(e.target.files);
  const supportedExtensions = new Set(['mp3', 'mpeg', 'mp2', 'mpga', 'wav', 'wave', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac']);
  const supportedFiles = selectedFiles.filter(file => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return file.type.startsWith('audio/') || supportedExtensions.has(extension);
  });
  const rejectedCount = selectedFiles.length - supportedFiles.length;
  if (rejectedCount) {
    showToast(`${rejectedCount} Datei(en) übersprungen: Bitte MP3/MPEG oder eine Audiodatei auswählen.`);
  }
  const tooLargeCount = cloudReady
    ? supportedFiles.filter(file => file.size > 50 * 1024 * 1024).length
    : 0;
  if (tooLargeCount) {
    showToast(`${tooLargeCount} Datei(en) übersprungen: Cloud-Audiodateien dürfen höchstens 50 MiB groß sein.`);
  }
  const files = supportedFiles.filter(file => !cloudReady || file.size <= 50 * 1024 * 1024);
  if (!files.length) {
    e.target.value = '';
    return;
  }
  let targetPl = state.playlists.find(p => p.id === uploadTargetPlaylistId) || state.playlists[0];
  let createdPlaylist = false;
  if (!targetPl) {
    targetPl = {
      id: 'pl-custom',
      title: 'Eigene Lieder',
      description: 'Deine hochgeladenen Tracks',
      cover: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=400&q=80',
      tracks: []
    };
    createdPlaylist = true;
  }

  let uploadedCount = 0;
  for (const file of files) {
    const fileId = 'file-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    let cloudPath = '';
    let addedTrack = null;
    try {
      await dbPut('files', { id: fileId, blob: file, name: file.name });
      if (cloudReady) {
        cloudPath = await cloud.uploadAudio(
          fileId,
          normalizedAudioBlob(file, file.name),
          file.name
        );
      }

      const cleanName = file.name.replace(/\.[^/.]+$/, '');
      const parts = cleanName.split(' - ');
      const artist = parts.length > 1 ? parts[0].trim() : 'Eigener Upload';
      const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : cleanName;

      addedTrack = {
        id: 'tr-' + fileId,
        fileId,
        ...(cloudPath ? { cloudPath } : {}),
        title,
        artist,
        album: targetPl.title || 'Lokale Bibliothek',
        duration: 0,
        cover: targetPl.cover || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=200&q=80'
      };
      targetPl.tracks.push(addedTrack);
      if (createdPlaylist && !state.playlists.includes(targetPl)) state.playlists.push(targetPl);
      await persistPlaylist(targetPl);
      uploadedCount++;
    } catch (error) {
      if (addedTrack) targetPl.tracks = targetPl.tracks.filter(track => track.id !== addedTrack.id);
      if (createdPlaylist && targetPl.tracks.length === 0) {
        state.playlists = state.playlists.filter(playlist => playlist !== targetPl);
      }
      try {
        await dbDelete('files', fileId);
      } catch (cleanupError) {
        showToast(`Lokale Restdatei konnte nicht entfernt werden: ${cleanupError.message}`);
      }
      if (cloudPath) {
        try {
          await cloud.deleteAudio(cloudPath);
        } catch (cleanupError) {
          showToast(`Cloud-Restdatei konnte nicht entfernt werden: ${cleanupError.message}`);
        }
      }
      showToast(`Upload von „${file.name}“ fehlgeschlagen: ${error.message}`);
      break;
    }
  }

  if (uploadedCount > 0) {
    renderSidebarPlaylists();
    openPlaylist(targetPl.id);
    showToast(`${uploadedCount} Lied(er) zu "${targetPl.title}" hinzugefügt!`);
  }
  e.target.value = '';
});

// Spotify Playlist Import (inkl. WhatsApp-Link-Erkennung)
const SAMPLE_SPOTIFY = {
  fasching2027: {
    spotifyId: FASCHINGSWAGEN_ID,
    title: 'Faschingswagen 2027🥳',
    cover: FASCHINGSWAGEN_TRACKS[0]?.cover || FASCHINGSWAGEN_COVER,
    tracks: FASCHINGSWAGEN_TRACKS
  }
};

async function fetchWithCorsFallback(targetUrl) {
  const proxies = [
    (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
    (u) => `https://corsproxy.io/?${encodeURIComponent(u)}`,
    (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`
  ];
  for (const makeUrl of proxies) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(makeUrl(targetUrl), { signal: controller.signal });
        if (res.ok) return await res.text();
      } finally {
        clearTimeout(timer);
      }
    } catch (_) {}
  }
  return null;
}

function extractSpotifyPlaylistId(input) {
  const uriMatch = input.match(/spotify:playlist:([a-zA-Z0-9]+)/);
  if (uriMatch) return uriMatch[1];
  const urlMatch = input.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?playlist\/([a-zA-Z0-9]+)/);
  if (urlMatch) return urlMatch[1];
  const idMatch = input.match(/\b([a-zA-Z0-9]{22})\b/);
  if (idMatch) return idMatch[1];
  return input.trim().split('?')[0];
}

async function fetchSpotifyTracksFromWeb(plId) {
  let title = '';
  let cover = '';
  let tracks = [];

  // 1. oEmbed für echten Playlist-Namen & Cover
  try {
    const res = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/playlist/${plId}`);
    if (res.ok) {
      const data = await res.json();
      if (data.title) title = data.title;
      if (data.thumbnail_url) cover = data.thumbnail_url;
    }
  } catch (_) {}

  // 2. Embed-Seite auslesen (__NEXT_DATA__ enthält bis zu 100 echte Titel & Künstler)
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
          tracks = trackList.map((t, idx) => {
            const spotifyTrackId = (t.uri || '').match(/^spotify:track:([a-zA-Z0-9]{22})$/)?.[1]
              || (t.id || '').match(/^[a-zA-Z0-9]{22}$/)?.[0]
              || '';
            return {
              id: 'sp-' + plId + '-' + idx,
              spotifyTrackId,
              spotifyPlaylistId: plId,
              title: t.title || `Track ${idx + 1}`,
              artist: t.subtitle || 'Spotify Artist',
              album: title || 'Spotify Playlist',
              duration: t.duration ? Math.round(t.duration / 1000) : 200,
              cover: cover || FASCHINGSWAGEN_COVER
            };
          });
        }
      } catch (_) {}
    }
  }

  return { title, cover, tracks };
}

function parseManualTrackLines(rawText, albumTitle, coverUrl) {
  if (!rawText || !rawText.trim()) return [];
  return rawText
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map((line, idx) => {
      const clean = line.replace(/^\d+[\.\)\-\s]+/, '');
      const parts = clean.split(/\s[-–—]\s/);
      const artist = parts.length > 1 ? parts[0].trim() : 'Spotify Artist';
      const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : clean;
      return {
        id: 'man-' + Date.now() + '-' + idx,
        title,
        artist,
        album: albumTitle,
        duration: 205,
        cover: coverUrl
      };
    });
}

async function importSpotifyPlaylist(urlOrKey, manualLines = '') {
  const status = document.getElementById('import-status');
  status.textContent = 'Lade komplette Playlist und alle Lieder...';

  let newPl = null;
  if (SAMPLE_SPOTIFY[urlOrKey]) {
    const s = SAMPLE_SPOTIFY[urlOrKey];
    newPl = {
      id: 'pl-' + Date.now(),
      spotifyId: s.spotifyId,
      title: s.title,
      description: s.tracks.length
        ? `Importiert aus Spotify (${s.tracks.length} Titel) • Originalwiedergabe im Spotify-Player`
        : 'Originalwiedergabe über den offiziellen Spotify-Player',
      cover: s.cover,
      tracks: structuredClone(s.tracks)
    };
  } else {
    const plId = extractSpotifyPlaylistId(urlOrKey);
    const fetched = plId === FASCHINGSWAGEN_ID
      ? {
          title: 'Faschingswagen 2027🥳',
          cover: FASCHINGSWAGEN_TRACKS[0]?.cover || FASCHINGSWAGEN_COVER,
          tracks: structuredClone(FASCHINGSWAGEN_TRACKS)
        }
      : await fetchSpotifyTracksFromWeb(plId);

    // Falls es deine Faschingswagen 2027🥳 ID ist und externe Proxys blockiert sind:
    if (plId === FASCHINGSWAGEN_ID && fetched.tracks.length === 0) {
      fetched.title = fetched.title || 'Faschingswagen 2027🥳';
      fetched.cover = fetched.cover || FASCHINGSWAGEN_COVER;
      fetched.tracks = structuredClone(DEFAULT_PLAYLISTS[0].tracks);
    }

    const title = fetched.title || 'Spotify Playlist (' + plId.slice(0, 6) + ')';
    const cover = fetched.cover || FASCHINGSWAGEN_COVER;
    const manualTracks = parseManualTrackLines(manualLines, title, cover);
    const tracks = (manualTracks.length > 0 ? manualTracks : fetched.tracks).map(track => ({
      ...track,
      spotifyPlaylistId: plId
    }));

    if (tracks.length === 0 && !/^[a-zA-Z0-9]{22}$/.test(plId)) {
      status.textContent = 'Hinweis: Spotify blockiert gerade den automatischen Abruf. Füge unten im Textfeld deine Songzeilen (Künstler - Titel) ein oder wähle eine Schnelltest-Playlist!';
      return;
    }

    newPl = {
      id: 'pl-' + Date.now(),
      spotifyId: plId,
      title,
      description: `Importiert von Spotify (${tracks.length} Titel) • Originalwiedergabe im Spotify-Player`,
      cover,
      tracks
    };
  }

  state.playlists.push(newPl);
  await persistPlaylist(newPl);
  renderSidebarPlaylists();
  openPlaylist(newPl.id);
  document.getElementById('modal-import').style.display = 'none';
  document.getElementById('spotify-url-input').value = '';
  const manualBox = document.getElementById('spotify-manual-tracks');
  if (manualBox) manualBox.value = '';
  status.textContent = '';
  showToast(`Playlist "${newPl.title}" (${newPl.tracks.length} Lieder) importiert!`);
}

// Spotify Jam (BroadcastChannel Real-Time Sync)
function startJam(code = null, isHost = true) {
  if (!('BroadcastChannel' in window)) {
    showToast('Tab-Jam wird von diesem Browser nicht unterstützt.');
    return;
  }
  const roomCode = code || 'JAM-' + Math.floor(1000 + Math.random() * 9000);
  let channel;
  try {
    channel = new BroadcastChannel('spotyjam_' + roomCode);
  } catch (error) {
    showToast(`Tab-Jam konnte nicht gestartet werden: ${error.message}`);
    return;
  }
  if (state.jam.channel) state.jam.channel.close();

  state.jam.active = true;
  state.jam.code = roomCode;
  state.jam.isHost = isHost;
  state.jam.users = [state.jam.userName];
  state.jam.channel = channel;

  state.jam.channel.onmessage = (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (msg.type === 'JOIN') {
      if (typeof msg.user !== 'string' || msg.user.length > 80) return;
      if (!state.jam.users.includes(msg.user)) state.jam.users.push(msg.user);
      renderJamPanel();
      broadcastJam({ type: 'USERS_SYNC', users: state.jam.users });
    } else if (msg.type === 'USERS_SYNC') {
      if (!Array.isArray(msg.users) || msg.users.length > 50 ||
          msg.users.some(user => typeof user !== 'string' || user.length > 80)) return;
      state.jam.users = msg.users;
      renderJamPanel();
    } else if (msg.type === 'SYNC_PLAY') {
      if (!msg.track || typeof msg.track.title !== 'string' ||
          !Array.isArray(msg.queue) || !Number.isInteger(msg.queueIndex) ||
          msg.queueIndex < 0 || msg.queueIndex >= msg.queue.length) return;
      playTrack(msg.track, msg.queue, msg.queueIndex, true)
        .catch(error => showToast(`Tab-Jam-Wiedergabe fehlgeschlagen: ${error.message}`));
      state.priorityQueueCount = Number.isInteger(msg.priorityQueueCount)
        ? Math.max(0, Math.min(msg.priorityQueueCount, msg.queue.length - msg.queueIndex - 1))
        : 0;
    } else if (msg.type === 'SYNC_QUEUE') {
      if (!Array.isArray(msg.queue) || !Number.isInteger(msg.queueIndex) ||
          msg.queueIndex < -1 || msg.queueIndex >= msg.queue.length ||
          !Number.isInteger(msg.priorityQueueCount) ||
          msg.priorityQueueCount < 0 ||
          msg.priorityQueueCount > msg.queue.length - msg.queueIndex - 1) return;
      state.queue = msg.queue.slice();
      state.queueIndex = msg.queueIndex;
      state.priorityQueueCount = msg.priorityQueueCount;
      spotifyManualQueue = state.queue.length > 1;
      renderQueuePanel();
      renderJamPanel();
    } else if (msg.type === 'SYNC_STATE') {
      if (typeof msg.isPlaying !== 'boolean') return;
      if (msg.isPlaying && audio.paused) {
        audio.play().catch(error => showToast(`Tab-Jam-Wiedergabe fehlgeschlagen: ${error.message}`));
      }
      else if (!msg.isPlaying && !audio.paused) audio.pause();
      state.isPlaying = msg.isPlaying;
      document.getElementById('btn-play-pause').textContent = state.isPlaying ? '⏸' : '▶';
    } else if (msg.type === 'SYNC_SEEK') {
      if (Number.isFinite(msg.time) && msg.time >= 0) audio.currentTime = msg.time;
    }
  };

  broadcastJam({ type: 'JOIN', user: state.jam.userName });
  document.getElementById('btn-toggle-jam').classList.add('active');
  renderJamPanel();
  showToast(`Tab-Jam ${roomCode} gestartet!`);
}

function broadcastJam(payload) {
  if (state.jam.active && state.jam.channel) state.jam.channel.postMessage(payload);
}

function leaveJam() {
  if (state.jam.channel) state.jam.channel.close();
  state.jam.channel = null;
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
  document.getElementById('jam-users-list').innerHTML = state.jam.users
    .map(user => `<li><span>🎧 ${escapeHtml(user)}</span></li>`).join('');
  document.getElementById('jam-queue-list').innerHTML = state.queue.slice(state.queueIndex + 1, state.queueIndex + 6)
    .map(track => `<li><span>${escapeHtml(track.title)}</span><span style="color:#b3b3b3;font-size:0.75rem;">${escapeHtml(track.artist)}</span></li>`).join('');
}

function renderQueuePanel() {
  const cur = state.queue[state.queueIndex];
  document.getElementById('queue-now-playing').innerHTML = cur
    ? `<div style="font-weight:600;">${escapeHtml(cur.title)}</div><div style="font-size:0.78rem;color:#b3b3b3;">${escapeHtml(cur.artist)}</div>`
    : 'Nichts aktiv';
  document.getElementById('queue-list').innerHTML = state.queue.slice(state.queueIndex + 1)
    .map((track, index) => `
      <li>
        <span>${escapeHtml(track.title)}${index < state.priorityQueueCount ? `<small class="queue-priority">${index === 0 ? 'Als Nächstes' : 'Vorgemerkt'}</small>` : ''}</span>
        <span style="color:#b3b3b3;font-size:0.75rem;">${escapeHtml(track.artist)}</span>
      </li>
    `).join('');
}

// Views
function playlistTrackCountLabel(playlist) {
  return playlist.spotifyId && playlist.tracks.length === 0
    ? 'Originaltitel im Spotify-Player'
    : `${playlist.tracks.length} Titel`;
}

function renderSidebarPlaylists() {
  const el = document.getElementById('sidebar-playlists');
  el.innerHTML = state.playlists.map(pl => `
    <div class="playlist-item ${state.currentView.id === pl.id ? 'active' : ''}" data-pl-id="${escapeHtml(pl.id)}">
      <img src="${escapeHtml(safeImageUrl(pl.cover))}" alt="" />
      <div class="playlist-item-info" style="flex:1;">
        <div class="playlist-item-title">${escapeHtml(pl.title)}</div>
        <div class="playlist-item-sub">${playlistTrackCountLabel(pl)}</div>
      </div>
      <button class="icon-btn danger delete-pl-mini" data-del-pl="${escapeHtml(pl.id)}" title="Ganze Playlist löschen">🗑️</button>
    </div>
  `).join('');

  el.querySelectorAll('.playlist-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('.delete-pl-mini')) return;
      openPlaylist(item.dataset.plId);
    });
  });

  el.querySelectorAll('.delete-pl-mini').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePlaylist(btn.dataset.delPl);
    });
  });
}

function renderHome() {
  state.currentView = { type: 'home', id: null };
  document.getElementById('app-shell').classList.remove('playlist-view');
  document.getElementById('app-shell').classList.add('home-view');
  document.getElementById('topbar-search').style.display = 'none';
  const vc = document.getElementById('view-container');
  const totalTracks = state.playlists.reduce((count, playlist) => count + playlist.tracks.length, 0);
  vc.innerHTML = `
    <div class="home-dashboard">
      <section class="home-hero">
        <div class="home-hero-copy">
          <span class="home-kicker"><span></span> DEIN PLATZ FÜR MUSIK</span>
          <h1>Dein Sound.<br><span>Deine Runde.</span></h1>
          <p>Lieblingssongs, eigene Tracks und gute Leute — alles bereit für den nächsten Moment.</p>
          <div class="home-hero-actions">
            <button class="home-action home-action-primary" type="button" data-home-action="upload">♫ <span>Eigene Lieder</span></button>
            <button class="home-action" type="button" data-home-action="new-playlist">＋ <span>Playlist erstellen</span></button>
          </div>
          <div class="home-stats">
            <span><strong>${state.playlists.length}</strong> Playlists</span>
            <i></i>
            <span><strong>${totalTracks}</strong> Titel in deiner Sammlung</span>
          </div>
        </div>
        <div class="home-art" aria-hidden="true">
          <div class="home-art-glow"></div>
          <div class="home-orbit home-orbit-one"></div>
          <div class="home-orbit home-orbit-two"></div>
          <div class="home-vinyl"><div class="home-vinyl-label">♫</div></div>
          <div class="home-art-note home-art-note-one">♪</div>
          <div class="home-art-note home-art-note-two">♫</div>
          <div class="home-art-caption"><span></span> YOUR NEXT FAVORITE</div>
        </div>
      </section>
      <section class="home-playlists">
        <div class="home-section-heading">
          <div>
            <span class="home-overline">DEINE SAMMLUNG</span>
            <h2>Playlists für jeden Moment</h2>
          </div>
          <span class="home-playlist-count">${state.playlists.length} ${state.playlists.length === 1 ? 'Playlist' : 'Playlists'}</span>
        </div>
        ${state.playlists.length ? `<div class="card-grid home-card-grid">
      ${state.playlists.map(pl => `
        <div class="card" data-pl-id="${escapeHtml(pl.id)}">
          <button class="card-delete-btn" data-del-pl="${escapeHtml(pl.id)}" title="Ganze Playlist löschen">🗑️</button>
          <img src="${escapeHtml(safeImageUrl(pl.cover))}" alt="" />
          <div class="card-title">${escapeHtml(pl.title)}</div>
          <div class="card-sub">${playlistTrackCountLabel(pl)}</div>
        </div>
      `).join('')}
        </div>` : `<div class="home-empty-state"><span>♫</span><p>Deine nächste Lieblings-Playlist wartet schon.</p><button class="home-action home-action-primary" type="button" data-home-action="new-playlist">Playlist erstellen</button></div>`}
      </section>
    </div>
  `;
  vc.querySelectorAll('[data-home-action]').forEach(button => {
    button.addEventListener('click', () => {
      const targetId = button.dataset.homeAction === 'upload' ? 'btn-upload-songs' : 'btn-new-playlist';
      document.getElementById(targetId).click();
    });
  });
  vc.querySelectorAll('.card').forEach(c => {
    c.addEventListener('click', (e) => {
      if (e.target.closest('.card-delete-btn')) return;
      openPlaylist(c.dataset.plId);
    });
  });
  vc.querySelectorAll('.card-delete-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePlaylist(btn.dataset.delPl);
    });
  });
  renderSidebarPlaylists();
}

function openPlaylist(id) {
  const pl = state.playlists.find(p => p.id === id);
  if (!pl) return;
  state.currentView = { type: 'playlist', id };
  document.getElementById('app-shell').classList.remove('home-view');
  document.getElementById('app-shell').classList.add('playlist-view');
  document.getElementById('topbar-search').style.display = 'none';
  const vc = document.getElementById('view-container');

  vc.innerHTML = `
    <div class="playlist-hero">
      <img src="${escapeHtml(safeImageUrl(pl.cover))}" alt="" />
      <div class="playlist-hero-meta">
        <span style="font-size:0.78rem;font-weight:700;text-transform:uppercase;">Playlist</span>
        <h1>${escapeHtml(pl.title)}</h1>
        <p>${escapeHtml(pl.description)} • ${playlistTrackCountLabel(pl)}</p>
      </div>
    </div>
    <div class="playlist-actions-bar">
      <button class="play-big-btn" id="btn-play-pl" title="Playlist ab dem ersten Lied in dieser Reihenfolge abspielen">▶</button>
      <button class="secondary-btn" id="btn-pl-add-song" title="MP3/MPEG- und andere Audiodateien zu dieser Playlist hinzufügen">+ Eigenes Lied hinzufügen</button>
      <button class="secondary-btn" id="btn-pl-jam">🎧 Jam starten</button>
      <button class="secondary-btn danger-btn" id="btn-pl-delete-all">🗑️ Ganze Playlist löschen</button>
      <span class="playlist-order-hint">Lied ziehen oder mit ↑ / ↓ sortieren · ⏭ spielt es als Nächstes · ▶ startet bei Lied 1</span>
    </div>
    <table class="track-table">
      <thead><tr><th>#</th><th>Titel</th><th>Album</th><th>Dauer</th><th style="text-align:right;">Aktion</th></tr></thead>
      <tbody>
        ${pl.tracks.length === 0 ? `<tr><td colspan="5" style="color:#b3b3b3;padding:24px;text-align:center;">${pl.spotifyId ? 'Die Originaltitel findest du im offiziellen Spotify-Player oben.' : 'Noch keine Lieder in dieser Playlist.'}</td></tr>` :
        pl.tracks.map((t, i) => `
          <tr class="track-row" data-idx="${i}" draggable="true">
            <td>${i + 1}</td>
            <td>
              <div class="track-title-cell">
                <img src="${escapeHtml(safeImageUrl(t.cover || pl.cover))}" alt="" />
                <div>
                  <div style="font-weight:600;">${escapeHtml(t.title)}</div>
                  <div class="track-artist-sub">${escapeHtml(t.artist)}</div>
                </div>
              </div>
            </td>
            <td style="color:#b3b3b3;">${escapeHtml(t.album || '-')}</td>
            <td style="color:#b3b3b3;">${t.duration ? fmtTime(t.duration) : 'Voll'}</td>
            <td style="text-align:right;">
              <div class="track-actions">
                <button class="icon-btn btn-move-track" data-idx="${i}" data-direction="-1" title="Lied nach oben verschieben" aria-label="${escapeHtml(t.title)} nach oben verschieben" ${i === 0 ? 'disabled' : ''}>↑</button>
                <button class="icon-btn btn-move-track" data-idx="${i}" data-direction="1" title="Lied nach unten verschieben" aria-label="${escapeHtml(t.title)} nach unten verschieben" ${i === pl.tracks.length - 1 ? 'disabled' : ''}>↓</button>
                <button class="icon-btn btn-queue-track" data-idx="${i}" title="Als Nächstes abspielen" aria-label="${escapeHtml(t.title)} als Nächstes abspielen">⏭</button>
                <button class="icon-btn danger btn-del-track" data-idx="${i}" title="Lied aus Playlist löschen">🗑️</button>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  document.getElementById('btn-play-pl').addEventListener('click', () => {
    if (pl.spotifyId) playSpotifyPlaylist(pl);
    else if (pl.tracks.length) playTrack(pl.tracks[0], pl.tracks, 0);
  });
  document.getElementById('btn-pl-add-song').addEventListener('click', () => {
    uploadTargetPlaylistId = pl.id;
    document.getElementById('file-upload-input').click();
  });
  document.getElementById('btn-pl-jam').addEventListener('click', () => startJam());
  document.getElementById('btn-pl-delete-all').addEventListener('click', () => deletePlaylist(pl.id));

  let draggedTrackIndex = null;
  let suppressTrackClick = false;
  vc.querySelectorAll('.track-row').forEach(row => {
    row.addEventListener('click', (e) => {
      if (suppressTrackClick) {
        suppressTrackClick = false;
        return;
      }
      if (e.target.closest('.track-actions')) return;
      const idx = Number(row.dataset.idx);
      playTrack(pl.tracks[idx], pl.tracks, idx);
    });
    row.addEventListener('dragstart', (e) => {
      draggedTrackIndex = Number(row.dataset.idx);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(draggedTrackIndex));
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      draggedTrackIndex = null;
      row.classList.remove('dragging');
      vc.querySelectorAll('.track-row').forEach(trackRow => {
        trackRow.classList.remove('drag-over-top', 'drag-over-bottom');
      });
    });
    row.addEventListener('dragover', (e) => {
      if (draggedTrackIndex === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.toggle('drag-over-top', e.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2);
      row.classList.toggle('drag-over-bottom', e.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2);
    });
    row.addEventListener('dragleave', (e) => {
      if (row.contains(e.relatedTarget)) return;
      row.classList.remove('drag-over-top', 'drag-over-bottom');
    });
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over-top', 'drag-over-bottom');
      const sourceIndex = draggedTrackIndex;
      if (sourceIndex === null) return;
      const isBelowMiddle = e.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2;
      let targetIndex = Number(row.dataset.idx) + (isBelowMiddle ? 1 : 0);
      if (sourceIndex < targetIndex) targetIndex--;
      if (sourceIndex === targetIndex) return;
      suppressTrackClick = true;
      setTimeout(() => { suppressTrackClick = false; }, 0);
      try {
        await moveTrackInPlaylist(pl.id, sourceIndex, targetIndex);
      } catch (error) {
        showToast(`Reihenfolge konnte nicht gespeichert werden: ${error.message}`);
      }
    });
  });

  vc.querySelectorAll('.btn-move-track').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const trackIndex = Number(btn.dataset.idx);
        await moveTrackInPlaylist(pl.id, trackIndex, trackIndex + Number(btn.dataset.direction));
      } catch (error) {
        showToast(`Reihenfolge konnte nicht gespeichert werden: ${error.message}`);
      }
    });
  });

  vc.querySelectorAll('.btn-del-track').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeTrackFromPlaylist(pl.id, Number(btn.dataset.idx));
    });
  });

  vc.querySelectorAll('.btn-queue-track').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      addTrackToQueue(pl.tracks[Number(btn.dataset.idx)]);
    });
  });

  renderSidebarPlaylists();
}

function renderSearch(query = '') {
  state.currentView = { type: 'search', id: null };
  document.getElementById('app-shell').classList.remove('playlist-view', 'home-view');
  document.getElementById('topbar-search').style.display = 'block';
  const q = query.toLowerCase();
  const allTracks = state.playlists.flatMap(p => p.tracks.map(t => ({ ...t, pl: p })));
  const matches = q ? allTracks.filter(t => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q)) : allTracks.slice(0, 20);

  const vc = document.getElementById('view-container');
  vc.innerHTML = `
    <h2 class="section-title">${q ? `Ergebnisse für „${escapeHtml(query)}“` : 'Alle verfügbaren Titel'}</h2>
    <table class="track-table">
      <thead><tr><th>#</th><th>Titel</th><th>Playlist</th><th>Dauer</th><th style="text-align:right;">Aktion</th></tr></thead>
      <tbody>
        ${matches.map((t, i) => `
          <tr class="track-row" data-idx="${i}">
            <td>${i + 1}</td>
            <td><div class="track-title-cell"><img src="${escapeHtml(safeImageUrl(t.cover || t.pl.cover))}" /><div><div style="font-weight:600;">${escapeHtml(t.title)}</div><div class="track-artist-sub">${escapeHtml(t.artist)}</div></div></div></td>
            <td style="color:#b3b3b3;">${escapeHtml(t.pl.title)}</td>
            <td style="color:#b3b3b3;">${t.duration ? fmtTime(t.duration) : 'Voll'}</td>
            <td style="text-align:right;"><div class="track-actions"><button class="icon-btn btn-queue-track" data-idx="${i}" title="Als Nächstes abspielen" aria-label="${escapeHtml(t.title)} als Nächstes abspielen">⏭</button></div></td>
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
  vc.querySelectorAll('.btn-queue-track').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      addTrackToQueue(matches[Number(btn.dataset.idx)]);
    });
  });
}

// Equalizer UI & Visualizer
function buildEqSliders() {
  const container = document.getElementById('eq-sliders');
  container.innerHTML = EQ_FREQS.map((f, i) => `
    <div class="eq-band">
      <input type="range" min="-12" max="24" step="1" value="0" data-band="${i}" />
      <span>${f >= 1000 ? (f / 1000) + 'k' : f}</span>
    </div>
  `).join('');
  container.querySelectorAll('input').forEach(inp => {
    inp.addEventListener('input', (e) => {
      initAudioGraph();
      if (eqFilters[Number(e.target.dataset.band)]) {
        eqFilters[Number(e.target.dataset.band)].gain.value = Number(e.target.value);
      }
      eqValues[Number(e.target.dataset.band)] = Number(e.target.value);
      bassBustPreviousEq = null;
      document.querySelectorAll('[data-preset]').forEach(button => button.classList.remove('active'));
      document.getElementById('btn-bass-bust').setAttribute('aria-pressed', 'false');
    });
  });
}

function drawVisualizer() {
  const overlay = document.getElementById('fullscreen-overlay');
  if (overlay.style.display === 'none') return;
  if (analyser) {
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
document.getElementById('btn-spotify-connect').addEventListener('click', async () => {
  try {
    if (sessionStorage.getItem('spotify_refresh_token')) {
      await disconnectSpotifyAccount();
    } else {
      await startSpotifyLogin();
    }
  } catch (error) {
    showToast(`Spotify-Verbindung fehlgeschlagen: ${error.message}`);
  }
});

document.getElementById('btn-shuffle').addEventListener('click', (e) => {
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere die Wiedergabe im Spotify-Player.');
    return;
  }
  state.shuffle = !state.shuffle;
  e.target.classList.toggle('active', state.shuffle);
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.setShuffle(state.shuffle).catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
  }
});
document.getElementById('btn-repeat').addEventListener('click', (e) => {
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere die Wiedergabe im Spotify-Player.');
    return;
  }
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  const button = e.currentTarget;
  button.classList.toggle('active', state.repeat !== 'off');
  button.textContent = state.repeat === 'one' ? '🔂' : '🔁';
  button.title = state.repeat === 'one'
    ? 'Nur diesen Titel wiederholen (aktiv) – erneut klicken zum Ausschalten'
    : state.repeat === 'all'
      ? 'Ganze Warteschlange wiederholen (aktiv)'
      : 'Wiederholung ausgeschaltet';
  button.setAttribute('aria-label', button.title);
  if (state.spotifySdkActive && spotifyPlayer) {
    const spotifyRepeat = state.repeat === 'off' ? 'off' : state.repeat === 'all' ? 'context' : 'track';
    spotifyPlayer.setRepeat(spotifyRepeat).catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
  }
  showToast('Wiederholen: ' + state.repeat.toUpperCase());
});

document.getElementById('seek-bar').addEventListener('input', (e) => {
  if (state.spotifyEmbedActive) {
    e.target.value = 0;
    showToast('Bitte steuere die Wiedergabe im Spotify-Player.');
    return;
  }
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.getCurrentState().then(playerState => {
      if (playerState) return spotifyPlayer.seek((Number(e.target.value) / 100) * playerState.duration);
      return undefined;
    }).catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    return;
  }
  if (!audio.duration || !isFinite(audio.duration)) return;
  const t = (Number(e.target.value) / 100) * audio.duration;
  audio.currentTime = t;
  if (state.jam.active) broadcastJam({ type: 'SYNC_SEEK', time: t });
});

document.getElementById('volume-bar').addEventListener('input', (e) => {
  if (state.spotifyEmbedActive) {
    e.target.value = state.volume;
    showToast('Bitte steuere die Lautstärke im Spotify-Player.');
    return;
  }
  state.volume = Number(e.target.value);
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.setVolume(state.muted ? 0 : state.volume)
      .catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    return;
  }
  audio.volume = state.muted ? 0 : state.volume;
});

document.getElementById('btn-mute').addEventListener('click', (e) => {
  if (state.spotifyEmbedActive) {
    showToast('Bitte steuere die Lautstärke im Spotify-Player.');
    return;
  }
  state.muted = !state.muted;
  if (state.spotifySdkActive && spotifyPlayer) {
    spotifyPlayer.setVolume(state.muted ? 0 : state.volume)
      .catch(error => showToast(`Spotify-Steuerung fehlgeschlagen: ${error.message}`));
    e.target.textContent = state.muted ? '🔇' : '🔊';
    return;
  }
  audio.volume = state.muted ? 0 : state.volume;
  e.target.textContent = state.muted ? '🔇' : '🔊';
});

document.getElementById('btn-like-current').addEventListener('click', async () => {
  const cur = state.queue[state.queueIndex];
  if (!cur) return;
  if (state.likedIds.has(cur.id)) state.likedIds.delete(cur.id);
  else state.likedIds.add(cur.id);
  localStorage.setItem('spotyjam_likes', JSON.stringify([...state.likedIds]));
  updatePlayerUI(cur);
  await saveCloudWorkspace();
});

document.getElementById('cloud-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const emailInput = document.getElementById('cloud-login-email');
  const submitButton = document.getElementById('cloud-login-submit');
  const status = document.getElementById('cloud-auth-status');
  const email = emailInput.value.trim().toLowerCase();
  status.dataset.error = 'false';
  status.textContent = '';
  submitButton.disabled = true;
  try {
    await cloud.sendLoginLink(email);
    status.textContent = 'Falls diese Adresse eingeladen wurde, kommt ein Anmeldelink per E-Mail. Prüfe auch den Spam-Ordner.';
  } catch (error) {
    const errorMessage = String(error?.message || error);
    if (error?.status === 429 || /email rate limit exceeded|rate.?limit/i.test(errorMessage)) {
      status.textContent = 'Supabase hat das E-Mail-Limit erreicht. Der Standard-Mailversand ist auf wenige E-Mails pro Stunde begrenzt. Bitte jetzt nicht erneut klicken; warte, bis das Limit wieder frei ist. Für zuverlässige Anmeldungen muss ein eigener SMTP-Maildienst in Supabase eingerichtet werden.';
    } else {
      status.textContent = `Anmeldelink konnte nicht gesendet werden: ${errorMessage}`;
    }
    status.dataset.error = 'true';
  } finally {
    submitButton.disabled = false;
  }
});

document.getElementById('btn-copy-share-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(`${location.origin}${location.pathname}`);
    showToast('Privater SpotyJam-Link kopiert. Nur eingeladene Konten können sich anmelden.');
  } catch (error) {
    showToast(`Link konnte nicht kopiert werden: ${error.message}`);
  }
});

document.getElementById('btn-cloud-signout').addEventListener('click', async () => {
  try {
    await cloud.signOut();
    await disconnectSpotifyAccount();
    location.reload();
  } catch (error) {
    showToast(`Abmelden fehlgeschlagen: ${error.message}`);
  }
});

document.getElementById('btn-export-backup').addEventListener('click', async () => {
  try {
    await exportLibraryBackup();
  } catch (error) {
    showToast(`Sicherung konnte nicht erstellt werden: ${error.message}`);
  }
});

document.getElementById('btn-import-backup').addEventListener('click', () => {
  document.getElementById('backup-file-input').click();
});

document.getElementById('backup-file-input').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    await importLibraryBackup(file);
  } catch (error) {
    showToast(`Sicherung konnte nicht importiert werden: ${error.message}`);
  } finally {
    event.target.value = '';
  }
});

// Modals & Panels
document.getElementById('btn-import-spotify').addEventListener('click', () => {
  document.getElementById('modal-import').style.display = 'flex';
});
document.getElementById('btn-confirm-import').addEventListener('click', () => {
  const val = document.getElementById('spotify-url-input').value.trim();
  const manual = document.getElementById('spotify-manual-tracks')?.value || '';
  if (val || manual.trim()) importSpotifyPlaylist(val || 'custom-list', manual);
});
document.querySelectorAll('[data-sample-playlist]').forEach(btn => {
  btn.addEventListener('click', () => importSpotifyPlaylist(btn.dataset.samplePlaylist));
});

document.getElementById('btn-open-eq').addEventListener('click', () => {
  document.getElementById('modal-eq').style.display = 'flex';
});
document.getElementById('btn-bass-bust').addEventListener('click', () => {
  toggleBassBust();
  if (state.spotifySdkActive || state.spotifyEmbedActive) {
    showToast('Bass Bust wirkt nur bei lokalen Audiodateien, nicht im Spotify-Player.');
  }
});
document.querySelectorAll('[data-preset]').forEach(btn => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset;
    if (preset === 'bass-bust') {
      toggleBassBust();
      return;
    }
    bassBustPreviousEq = null;
    applyEqPreset(preset);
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
  await persistPlaylist(pl);
  renderSidebarPlaylists();
  openPlaylist(pl.id);
});

// Jam Panel Events
document.getElementById('btn-toggle-jam').addEventListener('click', () => {
  const panel = document.getElementById('right-panel');
  if (window.matchMedia('(max-width: 700px)').matches) {
    panel.classList.toggle('mobile-open');
  } else {
    panel.classList.toggle('hidden');
  }
});
document.getElementById('btn-close-jam-mobile').addEventListener('click', () => {
  document.getElementById('right-panel').classList.remove('mobile-open');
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
  if (!navigator.clipboard?.writeText) {
    showToast('Clipboard-Zugriff ist in diesem Browser nicht verfügbar.');
    return;
  }
  navigator.clipboard.writeText(state.jam.code)
    .then(() => showToast('Tab-Jam-Code kopiert: ' + state.jam.code))
    .catch(error => showToast(`Jam-Code konnte nicht kopiert werden: ${error.message}`));
});

// Fullscreen & Sleep Timer & Shortcuts
document.getElementById('btn-fullscreen-player').addEventListener('click', () => {
  document.getElementById('fullscreen-overlay').style.display = 'flex';
  requestAnimationFrame(drawVisualizer);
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
      state.sleepTimerId = null;
      if (state.spotifySdkActive && spotifyPlayer) {
        spotifyPlayer.pause()
          .then(() => {
            state.isPlaying = false;
            document.getElementById('btn-play-pause').textContent = '▶';
            showToast('Sleep Timer: Wiedergabe gestoppt');
          })
          .catch(error => showToast(`Sleep Timer konnte Spotify nicht pausieren: ${error.message}`));
      } else if (state.spotifyEmbedActive) {
        showToast('Der Sleep Timer kann die Spotify-Vorschau nicht steuern.');
      } else if (!audio.paused) {
        audio.pause();
        state.isPlaying = false;
        document.getElementById('btn-play-pause').textContent = '▶';
        if (state.jam.active) {
          broadcastJam({ type: 'SYNC_STATE', isPlaying: false, time: audio.currentTime });
        }
        showToast('Sleep Timer: Wiedergabe gestoppt');
      }
    }, 30 * 60 * 1000);
    showToast('Sleep Timer: 30 Minuten aktiv');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
  if (e.code === 'ArrowRight') audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
  if (e.code === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 10);
});

// Init
(async function init() {
  try {
    if (!await initializeCloudWorkspace()) return;
  } catch (error) {
    if (cloud?.isConfigured() && cloud.isAuthRequired()) {
      showCloudGate(`Cloud konnte nicht gestartet werden: ${error.message}`, true);
    } else {
      showToast(`App konnte nicht gestartet werden: ${error.message}`);
    }
    return;
  }
  buildEqSliders();
  renderHome();
  drawVisualizer();
  try {
    const callbackHandled = await handleSpotifyAuthCallback();
    if (!callbackHandled) await restoreSpotifySession();
  } catch (error) {
    updateSpotifyConnectButton();
    showToast(`Spotify-Verbindung fehlgeschlagen: ${error.message}`);
  }
})();