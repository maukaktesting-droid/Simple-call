
const SUPABASE_URL = "https://extjzpoeyvizqewezgrr.supabase.co";
const SUPABASE_KEY = "sb_publishable_u5lKcPyCkD_NIY8ubuM5bQ_0J2926Yk";

const sb = window.supabase.createClient(
  SUPABASE_URL,
  SUPABASE_KEY
);

let user = null;
let profile = null;
let pc = null;
let stream = null;
let currentCall = null;
let incomingCall = null;
let callSubscription = null;
let inboxSubscription = null;
let muted = false;
let cameraDisabled = false;

const $ = id => document.getElementById(id);

function notify(message) {
  $("message").textContent = message;
}

function view(name) {
  ["auth", "dashboard", "calling", "incoming"].forEach(id => {
    $(id).hidden = id !== name;
  });
}

async function register() {
  const username = $("username").value.trim().toLowerCase();
  const email = $("email").value.trim().toLowerCase();
  const password = $("password").value;

  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    return notify("Username 3-20 karakter.");
  }

  if (password.length < 6) {
    return notify("Password minimal 6 karakter.");
  }

  try {
    const { data, error } = await sb.auth.signUp({
      email,
      password,
      options: {
        data: { username }
      }
    });

    if (error) throw error;

    if (data.session) {
      await initialize(data.user);
    } else {
      notify("Akun dibuat. Periksa email untuk konfirmasi jika diminta.");
    }
  } catch (e) {
    notify(e.message);
  }
}

async function login() {
  const email = $("email").value.trim().toLowerCase();
  const password = $("password").value;

  try {
    const { data, error } = await sb.auth.signInWithPassword({
      email,
      password
    });

    if (error) throw error;

    await initialize(data.user);
  } catch (e) {
    notify(e.message);
  }
}

async function initialize(authUser) {
  user = authUser;

  const { data, error } = await sb
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .single();

  if (error) throw error;

  profile = data;
  $("myAccount").textContent = "Login sebagai @" + profile.username;
  $("status").textContent = "Online";

  view("dashboard");
  setupIncomingListener();
}

async function logout() {
  await finishCall(false);
  await sb.auth.signOut();

  user = null;
  profile = null;

  if (inboxSubscription) {
    await sb.removeChannel(inboxSubscription);
    inboxSubscription = null;
  }

  $("status").textContent = "Offline";
  view("auth");
}

async function searchUsers() {
  const keyword = $("search").value.trim();

  if (!keyword) return;

  const results = $("results");
  results.innerHTML = "Mencari pengguna...";

  const { data, error } = await sb
    .from("profiles")
    .select("id, username, email")
    .or(
      `username.ilike.%${keyword}%,email.ilike.%${keyword}%`
    )
    .neq("id", user.id)
    .limit(20);

  if (error) {
    results.textContent = error.message;
    return;
  }

  results.innerHTML = "";

  if (!data.length) {
    results.textContent = "Pengguna tidak ditemukan.";
    return;
  }

  data.forEach(person => {
    const row = document.createElement("div");
    row.style.cssText =
      "padding:14px 0;border-bottom:1px solid #eee";

    const name = document.createElement("b");
    name.textContent = "@" + person.username;

    const voice = document.createElement("button");
    voice.textContent = "Voice Call";
    voice.onclick = () => startCall(person, "voice");

    const video = document.createElement("button");
    video.textContent = "Video Call";
    video.onclick = () => startCall(person, "video");

    row.append(name, voice, video);
    results.appendChild(row);
  });
}

async function setupIncomingListener() {
  if (inboxSubscription) {
    await sb.removeChannel(inboxSubscription);
  }

  inboxSubscription = sb
    .channel("incoming-" + user.id)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "call_rooms",
        filter: "callee_id=eq." + user.id
      },
      payload => {
        const call = payload.new;

        if (call.status === "ringing" && !currentCall && !incomingCall) {
          showIncoming(call);
        }
      }
    )
    .subscribe();
}

function showIncoming(call) {
  incomingCall = call;

  $("incomingName").textContent =
    "Panggilan dari pengguna";

  view("incoming");
}

async function createPeer(callId) {
  pc = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  });

  const remote = new MediaStream();

  $("remoteVideo").srcObject = remote;

  pc.ontrack = event => {
    event.streams[0].getTracks().forEach(track => {
      remote.addTrack(track);
    });
  };

  pc.onicecandidate = async event => {
    if (!event.candidate) return;

    const { error } = await sb
      .from("call_ice")
      .insert({
        call_id: callId,
        sender_id: user.id,
        candidate: event.candidate.toJSON()
      });

    if (error) console.error(error);
  };

  pc.onconnectionstatechange = () => {
    $("callStatus").textContent = pc.connectionState;
  };

  stream.getTracks().forEach(track => {
    pc.addTrack(track, stream);
  });
}

async function listenForCandidates(callId) {
  callSubscription = sb
    .channel("ice-" + callId)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "call_ice",
        filter: "call_id=eq." + callId
      },
      async payload => {
        const item = payload.new;

        if (
          item.sender_id !== user.id &&
          pc &&
          pc.remoteDescription
        ) {
          try {
            await pc.addIceCandidate(
              new RTCIceCandidate(item.candidate)
            );
          } catch (e) {
            console.warn(e);
          }
        }
      }
    )
    .subscribe();
}

async function loadExistingCandidates(callId) {
  const { data, error } = await sb
    .from("call_ice")
    .select("*")
    .eq("call_id", callId)
    .neq("sender_id", user.id);

  if (error) throw error;

  for (const item of data) {
    if (pc.remoteDescription) {
      try {
        await pc.addIceCandidate(
          new RTCIceCandidate(item.candidate)
        );
      } catch (e) {
        console.warn(e);
      }
    }
  }
}

async function prepareMedia(type) {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: type === "video"
  });

  $("localVideo").srcObject = stream;
}

async function startCall(person, type) {
  try {
    await prepareMedia(type);

    const id = crypto.randomUUID();

    currentCall = {
      id,
      peer: person,
      type
    };

    await createPeer(id);

    const offer = await pc.createOffer();

    await pc.setLocalDescription(offer);

    const { error } = await sb
      .from("call_rooms")
      .insert({
        id,
        caller_id: user.id,
        callee_id: person.id,
        status: "ringing",
        offer
      });

    if (error) throw error;

    await listenForCandidates(id);

    sb.channel("answer-" + id)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "call_rooms",
          filter: "id=eq." + id
        },
        async payload => {
          const room = payload.new;

          if (room.status === "active" && room.answer && pc) {
            if (!pc.remoteDescription) {
              await pc.setRemoteDescription(room.answer);
              $("callStatus").textContent = "Terhubung";
            }
          }

          if (["rejected", "ended"].includes(room.status)) {
            finishCall(false);
          }
        }
      )
      .subscribe();

    $("callName").textContent = "@" + person.username;
    $("callStatus").textContent = "Memanggil...";
    view("calling");

  } catch (e) {
    alert("Gagal memulai panggilan: " + e.message);
    await finishCall(false);
  }
}

async function acceptCall() {
  if (!incomingCall) return;

  const room = incomingCall;

  try {
    await prepareMedia(
      room.offer?.sdp?.includes("m=video") ? "video" : "voice"
    );

    currentCall = { id: room.id, peer: null };

    await createPeer(room.id);
    await listenForCandidates(room.id);

    await pc.setRemoteDescription(room.offer);

    await loadExistingCandidates(room.id);

    const answer = await pc.createAnswer();

    await pc.setLocalDescription(answer);

    const { error } = await sb
      .from("call_rooms")
      .update({
        answer,
        status: "active"
      })
      .eq("id", room.id);

    if (error) throw error;

    incomingCall = null;

    $("callName").textContent = "Easy Call";
    $("callStatus").textContent = "Terhubung";

    view("calling");

  } catch (e) {
    alert("Gagal mengangkat panggilan: " + e.message);
    await finishCall(true);
  }
}

async function rejectCall() {
  if (!incomingCall) return;

  await sb
    .from("call_rooms")
    .update({ status: "rejected" })
    .eq("id", incomingCall.id);

  incomingCall = null;
  view("dashboard");
}

function toggleMute() {
  if (!stream) return;

  muted = !muted;

  stream.getAudioTracks().forEach(track => {
    track.enabled = !muted;
  });
}

function toggleCamera() {
  if (!stream) return;

  cameraDisabled = !cameraDisabled;

  stream.getVideoTracks().forEach(track => {
    track.enabled = !cameraDisabled;
  });
}

async function endCall() {
  await finishCall(true);
}

async function finishCall(updateServer) {
  if (updateServer && currentCall) {
    await sb
      .from("call_rooms")
      .update({ status: "ended" })
      .eq("id", currentCall.id);
  }

  if (pc) {
    pc.close();
    pc = null;
  }

  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }

  if (callSubscription) {
    await sb.removeChannel(callSubscription);
    callSubscription = null;
  }

  currentCall = null;
  incomingCall = null;

  $("remoteVideo").srcObject = null;
  $("localVideo").srcObject = null;

  muted = false;
  cameraDisabled = false;

  if (user) view("dashboard");
}

sb.auth.getSession().then(({ data }) => {
  if (data.session) {
    initialize(data.session.user).catch(e => notify(e.message));
  }
});
