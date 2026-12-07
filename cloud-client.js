window.SpotyJamCloud = (() => {
  const config = window.SPOTYJAM_SUPABASE_CONFIG;
  const bucketName = 'spotyjam-audio';
  const sdkUrl = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0';
  let client = null;
  let currentUser = null;
  const clientId = window.crypto?.randomUUID
    ? window.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  async function loadSdk() {
    if (window.supabase?.createClient) return;
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = sdkUrl;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Supabase-Bibliothek konnte nicht geladen werden.'));
      document.head.appendChild(script);
    });
  }

  function isConfigured() {
    return Boolean(config?.url && config?.anonKey);
  }

  function isAuthRequired() {
    return config?.authRequired !== false;
  }

  function requireClient() {
    if (!client) throw new Error('Der Cloud-Client wurde noch nicht initialisiert.');
    return client;
  }

  function getProjectUrl() {
    let projectUrl;
    try {
      projectUrl = new URL(config.url);
    } catch {
      throw new Error('Ungültige Supabase Project URL. Verwende die Basis-URL deines Projekts.');
    }

    if (projectUrl.pathname !== '/' || projectUrl.search || projectUrl.hash) {
      throw new Error('Die Supabase Project URL darf keinen Pfad wie /rest/v1/ enthalten. Verwende nur https://<project-ref>.supabase.co.');
    }
    return projectUrl.origin;
  }

  async function initialize() {
    if (!isConfigured()) return null;
    if (config.anonKey.startsWith('sb_secret_')) {
      throw new Error('Der Secret-Key gehört nicht in eine Browser-App. Verwende nur den Publishable-/Anon-Key.');
    }
    const keyPayload = config.anonKey.split('.')[1];
    if (keyPayload) {
      try {
        const claims = JSON.parse(atob(keyPayload.replace(/-/g, '+').replace(/_/g, '/')));
        if (claims.role === 'service_role') {
          throw new Error('Der Service-Role-Key ist geheim und darf nicht in supabase-config.js stehen.');
        }
      } catch (error) {
        if (error.message.includes('Service-Role-Key')) throw error;
      }
    }
    await loadSdk();
    if (!window.supabase?.createClient) {
      throw new Error('Die Supabase-Bibliothek konnte nicht geladen werden.');
    }

    client = window.supabase.createClient(getProjectUrl(), config.anonKey, {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: true,
        persistSession: true
      }
    });

    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    currentUser = data.session?.user || null;
    return currentUser;
  }

  async function isAllowedMember() {
    const supabase = requireClient();
    const { data, error } = await supabase.rpc('spotyjam_is_allowed');
    if (error) throw error;
    return data === true;
  }

  async function sendLoginLink(email) {
    const supabase = requireClient();
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: `${location.origin}/index.html`,
        shouldCreateUser: false
      }
    });
    if (error) throw error;
  }

  async function signOut() {
    const supabase = requireClient();
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    currentUser = null;
  }

  async function loadWorkspace() {
    const supabase = requireClient();
    const { data, error } = await supabase
      .from('spotyjam_shared_state')
      .select('playlists, liked_ids, client_id, updated_at')
      .eq('id', 'main')
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function saveWorkspace({ playlists, likedIds }) {
    const supabase = requireClient();
    const { data, error } = await supabase
      .from('spotyjam_shared_state')
      .upsert({
        id: 'main',
        playlists,
        liked_ids: likedIds,
        client_id: clientId
      }, { onConflict: 'id' })
      .select('client_id, updated_at')
      .single();
    if (error) throw error;
    return data;
  }

  async function uploadAudio(fileId, blob, originalName) {
    if (!/^[A-Za-z0-9_-]+$/.test(fileId)) {
      throw new Error('Ungültige Audio-ID. Die Datei wurde nicht hochgeladen.');
    }
    const supabase = requireClient();
    const safeName = (originalName || 'audio').replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `songs/${fileId}/${safeName}`;
    const { error } = await supabase.storage
      .from(bucketName)
      .upload(path, blob, {
        cacheControl: '3600',
        contentType: blob.type || 'application/octet-stream',
        upsert: true
      });
    if (error) throw error;
    return path;
  }

  async function downloadAudio(path) {
    const supabase = requireClient();
    const { data, error } = await supabase.storage.from(bucketName).download(path);
    if (error) throw error;
    return data;
  }

  async function deleteAudio(path) {
    const supabase = requireClient();
    const { error } = await supabase.storage.from(bucketName).remove([path]);
    if (error) throw error;
  }

  return {
    deleteAudio,
    downloadAudio,
    initialize,
    isAllowedMember,
    isConfigured,
    isAuthRequired,
    loadWorkspace,
    saveWorkspace,
    sendLoginLink,
    signOut,
    uploadAudio,
    get currentUser() {
      return currentUser;
    },
    get clientId() {
      return clientId;
    }
  };
})();
