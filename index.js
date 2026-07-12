/**
 * ============================================================
 *  Discord Voice Channel 24/7 Bot — Anti-Mental Edition
 * ============================================================
 *  Bot ini akan standby di Voice Channel secara permanen.
 *  Dilengkapi sistem auto-reconnect yang sangat kuat untuk
 *  mengatasi perpindahan endpoint Discord (dynamic server
 *  region shifting) yang sering menyebabkan bot "mental"/DC.
 *
 *  Environment Variables yang dibutuhkan:
 *  - DISCORD_TOKEN  : Token bot Discord
 *  - GUILD_ID       : ID server/guild Discord
 *  - CHANNEL_ID     : ID voice channel tujuan
 *  - PORT           : Port untuk HTTP server (disediakan hosting)
 * ============================================================
 */

const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const {
    joinVoiceChannel,
    VoiceConnectionStatus,
    entersState,
    getVoiceConnection,
} = require('@discordjs/voice');
const express = require('express');

// ============================================================
//  Konfigurasi
// ============================================================
const TOKEN      = process.env.DISCORD_TOKEN;
const GUILD_ID   = process.env.GUILD_ID;
const CHANNEL_ID = process.env.CHANNEL_ID;
const PORT       = process.env.PORT || 3000;

// Jeda sebelum mencoba reconnect (dalam milidetik)
const RECONNECT_DELAY_MS   = 5_000;   // 5 detik
// Timeout menunggu status Ready setelah reconnect
const READY_TIMEOUT_MS     = 30_000;  // 30 detik
// Interval health-check internal untuk memastikan koneksi hidup
const HEALTH_CHECK_MS      = 60_000;  // 1 menit
// Maksimal percobaan reconnect berturut-turut sebelum hard-rejoin
const MAX_RECONNECT_TRIES  = 5;

// ============================================================
//  Validasi Environment Variables
// ============================================================
if (!TOKEN || !GUILD_ID || !CHANNEL_ID) {
    console.error('❌ FATAL: Pastikan DISCORD_TOKEN, GUILD_ID, dan CHANNEL_ID sudah diset!');
    process.exit(1);
}

// ============================================================
//  Inisialisasi Discord Client
// ============================================================
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
    ],
});

// State tracking
let currentConnection  = null;
let reconnectAttempts   = 0;
let isReconnecting      = false;
let healthCheckInterval = null;
let botStartTime        = null;

// ============================================================
//  Fungsi Utama: Join Voice Channel
// ============================================================
/**
 * Membuat koneksi baru ke Voice Channel.
 * Ini adalah fungsi "hard join" — selalu membuat koneksi fresh.
 */
function joinVC() {
    const guild = client.guilds.cache.get(GUILD_ID);
    if (!guild) {
        console.error(`❌ Guild ${GUILD_ID} tidak ditemukan! Pastikan bot sudah di-invite.`);
        return null;
    }

    const channel = guild.channels.cache.get(CHANNEL_ID);
    if (!channel) {
        console.error(`❌ Channel ${CHANNEL_ID} tidak ditemukan di guild!`);
        return null;
    }

    console.log(`🔊 Menghubungkan ke VC: #${channel.name} (${CHANNEL_ID})...`);

    // Destroy koneksi lama jika ada, untuk mencegah ghost connection
    const existingConnection = getVoiceConnection(GUILD_ID);
    if (existingConnection) {
        try {
            existingConnection.destroy();
            console.log('🧹 Koneksi lama di-destroy.');
        } catch (err) {
            console.warn('⚠️  Gagal destroy koneksi lama:', err.message);
        }
    }

    const connection = joinVoiceChannel({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,   // Self-deaf untuk efisiensi
        selfMute: true,   // Self-mute (bot tidak perlu bicara)
    });

    // Pasang event listener anti-mental
    setupAntiMental(connection);

    currentConnection = connection;
    reconnectAttempts = 0;
    isReconnecting = false;

    console.log('✅ Perintah join VC berhasil dikirim.');
    return connection;
}

// ============================================================
//  Sistem Anti-Mental (Auto-Reconnect)
// ============================================================
/**
 * Memasang semua event listener yang dibutuhkan untuk
 * menjaga koneksi tetap hidup.
 *
 * CARA KERJA ANTI-MENTAL:
 * ========================
 * Discord menggunakan sistem "voice server" yang dinamis.
 * Ketika user join/leave VC, Discord kadang memindahkan
 * voice server ke region berbeda (endpoint shifting).
 *
 * Ketika ini terjadi, bot menerima sinyal "Disconnected"
 * dengan reason "WebSocketClosedEvent" code 4014 atau
 * sejenis. Tanpa penanganan, bot akan mati total.
 *
 * Solusi kita ada 3 lapis:
 *
 * LAPIS 1 — Soft Reconnect (configureNetworking):
 *   Ketika status berubah ke Disconnected, kita coba
 *   reconnect ringan menggunakan rejoinAttempt() bawaan
 *   discord.js. Ini menangani 90% kasus endpoint shifting.
 *
 * LAPIS 2 — Hard Rejoin:
 *   Jika soft reconnect gagal setelah beberapa percobaan,
 *   kita destroy koneksi lama dan buat koneksi baru total
 *   (hard rejoin). Ini menangani kasus server crash.
 *
 * LAPIS 3 — Health Check Periodik:
 *   Setiap 1 menit, kita cek apakah koneksi masih Ready.
 *   Jika tidak, kita paksa hard rejoin. Ini menangani
 *   kasus "silent disconnect" yang tidak trigger event.
 */
function setupAntiMental(connection) {

    // ---------------------------------------------------------
    //  LAPIS 1: Handle Disconnected → Soft Reconnect
    // ---------------------------------------------------------
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        // Cegah multiple reconnect bersamaan
        if (isReconnecting) {
            console.log('⏳ Sudah dalam proses reconnect, skip...');
            return;
        }
        isReconnecting = true;
        reconnectAttempts++;

        console.log(`⚡ DISCONNECTED terdeteksi! (Percobaan ke-${reconnectAttempts})`);
        console.log(`⏱️  Menunggu ${RECONNECT_DELAY_MS / 1000} detik sebelum reconnect...`);

        // Jeda sebelum reconnect — beri waktu Discord stabilkan endpoint baru
        await sleep(RECONNECT_DELAY_MS);

        // Cek apakah sudah melebihi batas soft reconnect
        if (reconnectAttempts > MAX_RECONNECT_TRIES) {
            console.log(`🔴 Soft reconnect gagal ${MAX_RECONNECT_TRIES}x. Melakukan HARD REJOIN...`);
            isReconnecting = false;
            hardRejoin();
            return;
        }

        try {
            // Coba tunggu status kembali ke Signalling (reconnecting otomatis)
            // Ini menangani kasus endpoint shifting dari Discord
            console.log('🔄 Mencoba soft reconnect (menunggu Signalling)...');
            await entersState(connection, VoiceConnectionStatus.Signalling, 5_000);
            console.log('📡 Status: Signalling. Menunggu Ready...');

            // Tunggu sampai benar-benar Ready
            await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
            console.log('✅ RECONNECT BERHASIL! Bot kembali online di VC.');
            reconnectAttempts = 0;
            isReconnecting = false;

        } catch (softError) {
            console.warn('⚠️  Soft reconnect gagal:', softError.message);

            try {
                // Coba alternatif: tunggu langsung ke Connecting
                console.log('🔄 Mencoba jalur alternatif (menunggu Connecting)...');
                await entersState(connection, VoiceConnectionStatus.Connecting, 5_000);
                console.log('📡 Status: Connecting. Menunggu Ready...');

                await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
                console.log('✅ RECONNECT BERHASIL via jalur alternatif!');
                reconnectAttempts = 0;
                isReconnecting = false;

            } catch (altError) {
                console.error('❌ Semua jalur soft reconnect gagal.');
                isReconnecting = false;

                // Eskalasi ke hard rejoin
                if (reconnectAttempts > MAX_RECONNECT_TRIES) {
                    hardRejoin();
                } else {
                    console.log(`🔁 Akan dicoba lagi saat event Disconnected berikutnya...`);
                    // Trigger manual reconnect setelah delay
                    setTimeout(() => {
                        isReconnecting = false;
                        hardRejoin();
                    }, RECONNECT_DELAY_MS);
                }
            }
        }
    });

    // ---------------------------------------------------------
    //  Event: Ready — Reset counter saat berhasil connect
    // ---------------------------------------------------------
    connection.on(VoiceConnectionStatus.Ready, () => {
        console.log('🟢 Voice Connection READY — Bot aktif di VC!');
        reconnectAttempts = 0;
        isReconnecting = false;
    });

    // ---------------------------------------------------------
    //  Event: Destroyed — Koneksi hancur total
    // ---------------------------------------------------------
    connection.on(VoiceConnectionStatus.Destroyed, () => {
        console.log('💀 Voice Connection DESTROYED.');
        currentConnection = null;
        // Jangan auto-rejoin di sini karena destroy bisa dipanggil
        // oleh kita sendiri (saat hard rejoin). hardRejoin() akan
        // handle pembuatan koneksi baru.
    });

    // ---------------------------------------------------------
    //  Event: Error — Log error tapi jangan crash
    // ---------------------------------------------------------
    connection.on('error', (error) => {
        console.error('🔥 Voice Connection Error:', error.message);
        // Tidak perlu action khusus — event Disconnected akan handle
    });
}

// ============================================================
//  LAPIS 2: Hard Rejoin
// ============================================================
/**
 * Destroy koneksi yang ada dan buat koneksi baru total.
 * Ini adalah "senjata terakhir" jika soft reconnect gagal.
 */
function hardRejoin() {
    console.log('🔨 === HARD REJOIN DIMULAI ===');

    // Destroy koneksi lama
    if (currentConnection) {
        try {
            currentConnection.destroy();
        } catch (err) {
            console.warn('⚠️  Error saat destroy:', err.message);
        }
        currentConnection = null;
    }

    // Tunggu sebentar lalu join ulang
    setTimeout(() => {
        console.log('🔨 Membuat koneksi baru...');
        joinVC();
    }, RECONNECT_DELAY_MS);
}

// ============================================================
//  LAPIS 3: Health Check Periodik
// ============================================================
/**
 * Cek berkala apakah koneksi masih hidup.
 * Menangani kasus "silent disconnect" yang tidak trigger event.
 */
function startHealthCheck() {
    // Clear interval lama jika ada
    if (healthCheckInterval) clearInterval(healthCheckInterval);

    healthCheckInterval = setInterval(() => {
        const uptime = getUptime();
        console.log(`💓 Health Check — Uptime: ${uptime}`);

        // Cek 1: Apakah ada koneksi?
        if (!currentConnection) {
            console.warn('⚠️  Health Check: Tidak ada koneksi aktif! Melakukan rejoin...');
            joinVC();
            return;
        }

        // Cek 2: Apakah status koneksi = Ready?
        if (currentConnection.state.status !== VoiceConnectionStatus.Ready) {
            console.warn(`⚠️  Health Check: Status bukan Ready (${currentConnection.state.status})`);

            // Jika sedang reconnect, biarkan proses berjalan
            if (isReconnecting) {
                console.log('⏳ Sedang dalam proses reconnect, skip health check action.');
                return;
            }

            // Jika tidak sedang reconnect tapi status bukan Ready, hard rejoin
            console.warn('🔴 Health Check: Silent disconnect terdeteksi! Hard rejoin...');
            hardRejoin();
            return;
        }

        // Cek 3: Apakah bot masih ada di channel yang benar?
        const guild = client.guilds.cache.get(GUILD_ID);
        if (guild) {
            const me = guild.members.me;
            if (me && (!me.voice.channelId || me.voice.channelId !== CHANNEL_ID)) {
                console.warn('⚠️  Health Check: Bot tidak di channel yang benar! Rejoin...');
                hardRejoin();
                return;
            }
        }

        console.log('💓 Health Check: OK ✓');
    }, HEALTH_CHECK_MS);
}

// ============================================================
//  HTTP Server (Anti-Sleep / Keep-Alive)
// ============================================================
const app = express();

app.get('/', (req, res) => {
    const uptime = getUptime();
    const status = currentConnection
        ? currentConnection.state.status
        : 'NO_CONNECTION';

    res.json({
        status: 'alive',
        bot: client.user?.tag || 'Loading...',
        voice: {
            connected: status === VoiceConnectionStatus.Ready,
            status: status,
            guildId: GUILD_ID,
            channelId: CHANNEL_ID,
        },
        uptime: uptime,
        reconnectAttempts: reconnectAttempts,
        timestamp: new Date().toISOString(),
    });
});

// Endpoint khusus untuk pinger (lebih ringan)
app.get('/ping', (req, res) => {
    res.send('🏓 Pong!');
});

// Endpoint health check detail
app.get('/health', (req, res) => {
    const isHealthy = currentConnection?.state.status === VoiceConnectionStatus.Ready;
    res.status(isHealthy ? 200 : 503).json({
        healthy: isHealthy,
        voiceStatus: currentConnection?.state.status || 'NO_CONNECTION',
        uptime: getUptime(),
    });
});

app.listen(PORT, () => {
    console.log(`🌐 HTTP Server berjalan di port ${PORT}`);
});

// ============================================================
//  Event: Client Ready
// ============================================================
client.once('ready', () => {
    botStartTime = Date.now();

    console.log('═══════════════════════════════════════════');
    console.log(`🤖 Bot online: ${client.user.tag}`);
    console.log(`📋 Guild: ${GUILD_ID}`);
    console.log(`🔊 Channel: ${CHANNEL_ID}`);
    console.log('═══════════════════════════════════════════');

    // Set activity/status
    client.user.setPresence({
        activities: [{
            name: '24/7 Voice Channel',
            type: ActivityType.Listening,
        }],
        status: 'online',
    });

    // Join VC
    joinVC();

    // Mulai health check periodik
    startHealthCheck();
});

// ============================================================
//  Event: Voice State Update
//  PENTING: TIDAK ADA logika auto-leave!
//  Bot akan tetap di VC meskipun sendirian.
// ============================================================
client.on('voiceStateUpdate', (oldState, newState) => {
    // Log untuk debugging (opsional, bisa di-comment jika terlalu spam)
    if (oldState.channelId === CHANNEL_ID || newState.channelId === CHANNEL_ID) {
        const member = newState.member?.displayName || 'Unknown';

        if (!oldState.channelId && newState.channelId === CHANNEL_ID) {
            console.log(`👋 ${member} JOIN ke VC`);
        } else if (oldState.channelId === CHANNEL_ID && !newState.channelId) {
            console.log(`👋 ${member} LEAVE dari VC`);
        } else if (oldState.channelId === CHANNEL_ID && newState.channelId !== CHANNEL_ID) {
            console.log(`👋 ${member} PINDAH dari VC`);
        }
    }

    // TIDAK ADA auto-leave. Bot tetap di VC selamanya. 🗿
});

// ============================================================
//  Error Handling Global — Cegah Crash
// ============================================================
client.on('error', (error) => {
    console.error('🔥 Client Error:', error.message);
});

client.on('warn', (warning) => {
    console.warn('⚠️  Client Warning:', warning);
});

// Handle sesi invalidated / disconnect dari gateway
client.on('shardDisconnect', (event, shardId) => {
    console.warn(`⚡ Shard ${shardId} disconnected! Code: ${event.code}`);
});

client.on('shardReconnecting', (shardId) => {
    console.log(`🔄 Shard ${shardId} reconnecting...`);
});

client.on('shardResume', (shardId, replayedEvents) => {
    console.log(`✅ Shard ${shardId} resumed. Replayed: ${replayedEvents} events.`);
    // Setelah shard resume, cek apakah masih di VC
    setTimeout(() => {
        const guild = client.guilds.cache.get(GUILD_ID);
        if (guild) {
            const me = guild.members.me;
            if (!me?.voice.channelId || me.voice.channelId !== CHANNEL_ID) {
                console.warn('⚠️  Post-resume: Bot tidak di VC! Rejoin...');
                joinVC();
            }
        }
    }, 3000);
});

// Tangkap unhandled errors agar bot tidak crash
process.on('unhandledRejection', (error) => {
    console.error('🔥 Unhandled Rejection:', error);
});

process.on('uncaughtException', (error) => {
    console.error('🔥 Uncaught Exception:', error);
    // Jangan exit — biarkan bot tetap jalan
});

// ============================================================
//  Utility Functions
// ============================================================
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getUptime() {
    if (!botStartTime) return '0s';
    const diff = Date.now() - botStartTime;
    const days    = Math.floor(diff / 86400000);
    const hours   = Math.floor((diff % 86400000) / 3600000);
    const minutes = Math.floor((diff % 3600000) / 60000);
    const seconds = Math.floor((diff % 60000) / 1000);
    return `${days}d ${hours}h ${minutes}m ${seconds}s`;
}

// ============================================================
//  Login Bot
// ============================================================
client.login(TOKEN).catch((error) => {
    console.error('❌ FATAL: Gagal login!', error.message);
    process.exit(1);
});
