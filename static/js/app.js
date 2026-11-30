// Global state to store overclock configurations
let activeOverclocks = {};
let csrfToken = '';
let activeHardwareTab = 'gpus';
let activeDashTab = 'gpus';
let ocAllOpen = false;           // all-GPU overclock dialog state (button highlight)
let lastStatsData = null;
let lastHugepagesEnabled = false;

// ---- Cluster / remote rig state ----
let currentRigId = 'self';
let currentClusterId = null;     // selected cluster in the header dropdown (null = all rigs)
let clusterData = null;          // last /api/cluster/rigs payload
let activeView = 'cluster';      // cluster | accesses | dashboard
let editingRigId = null;         // rig being edited in rigModal
let editingAccess = null;        // {rigId, accessId} being edited in accessModal
let editingJumpId = null;        // jump server being edited in jumpModal
let clusterPollTimer = null;

// Build the API path for the currently managed rig:
// local rig -> direct /api/... ; remote rig -> /api/remote/<rigId>/api/...
function apiPath(path) {
    if (currentRigId === 'self' || !currentRigId) {
        return path;
    }
    return '/api/remote/' + encodeURIComponent(currentRigId) + '/' + path.replace(/^\//, '');
}

// Route API calls through the SSH proxy when a remote rig is selected
function apiFetch(path, options = {}) {
    return fetch(apiPath(path), options);
}

// Self-healing CSRF: if any POST fails with 403 (stale token after
// server restart or page reload), refresh the token and retry once
const _originalFetch = window.fetch;
window.fetch = async function(url, options = {}) {
    let response = await _originalFetch(url, options);
    const isApiPost = typeof url === 'string' && url.startsWith('/api/') && (options.method || 'GET').toUpperCase() === 'POST';
    if (response.status === 403 && isApiPost) {
        try {
            const statsRes = await _originalFetch('/api/stats');
            if (statsRes.ok) {
                const statsData = await statsRes.json();
                if (statsData.csrf_token) {
                    csrfToken = statsData.csrf_token;
                    options.headers = Object.assign({}, options.headers, { 'X-CSRF-Token': csrfToken });
                    response = await _originalFetch(url, options);
                }
            }
        } catch (e) {
            console.error('CSRF token refresh failed:', e);
        }
    }
    return response;
};

// All-GPU overclock dialog: opened from the toolbar, only in the GPU Cards
// sub-view of the GPUs tab — switching away closes it
function updateOcAllVisibility() {
    const inView = activeDashTab === 'gpus' && activeHardwareTab === 'gpus';
    if (ocAllOpen && !inView) {
        bootstrap.Modal.getOrCreateInstance(document.getElementById('ocAllContainer')).hide();
    }
    updateOcAllToggleStyle();
}

function updateOcAllToggleStyle() {
    const btn = document.getElementById('ocAllToggleBtn');
    btn.classList.toggle('btn-primary', ocAllOpen);
    btn.classList.toggle('btn-outline-primary', !ocAllOpen);
    btn.classList.toggle('active', ocAllOpen);
}

// Toggle between discrete GPU cards and CPU integrated graphics tab
function switchHardwareTab(showGpus) {
    const gpuContainer = document.getElementById('gpuContainer');
    const igpuContainer = document.getElementById('igpuContainer');
    const gpusBtn = document.getElementById('showGpusBtn');
    const igpusBtn = document.getElementById('showIgpusBtn');
    
    activeHardwareTab = showGpus ? 'gpus' : 'igpus';
    
    gpuContainer.classList.toggle('d-none', !showGpus);
    igpuContainer.classList.toggle('d-none', showGpus);
    // CPU Mining card belongs to the iGPU sub-view
    const cpuCard = document.getElementById('cpuCardContainer');
    if (cpuCard) cpuCard.classList.toggle('d-none', !(!showGpus && activeDashTab === 'gpus'));
    
    gpusBtn.classList.toggle('btn-primary', showGpus);
    gpusBtn.classList.toggle('btn-outline-primary', !showGpus);
    gpusBtn.classList.toggle('active', showGpus);
    igpusBtn.classList.toggle('btn-primary', !showGpus);
    igpusBtn.classList.toggle('btn-outline-primary', showGpus);
    igpusBtn.classList.toggle('active', !showGpus);

    // the all-GPU OC card belongs to the GPU Cards sub-view only
    updateOcAllVisibility();

    if (lastStatsData) {
        updateHardwareStatBoxes(lastStatsData);
    }
}

// Stat boxes reflect the active hardware tab (GPUs vs CPU iGPU)
function updateHardwareStatBoxes(data) {
    const gpuCountEl = document.getElementById('statGpuCount');
    const speedEl = document.getElementById('statTotalHashrate');
    if (!gpuCountEl || !speedEl || !data) return;

    if (activeHardwareTab === 'igpus') {
        const igpuCount = (data.igpus || []).length;
        gpuCountEl.textContent = igpuCount + ' iGPU' + (igpuCount === 1 ? '' : 's');

        // cpu.hashrate is raw H/s (xmrig log); show it in H/s / kH/s, matching the CPU card badge
        const cpuHash = (data.system.cpu && data.system.cpu.hashrate) || 0;
        speedEl.textContent = cpuHash > 1e6 ? fmtSpeed(cpuHash / 1e6)
            : cpuHash > 1000 ? (cpuHash / 1000).toFixed(2) + ' kH/s'
            : cpuHash.toFixed(0) + ' H/s';
    } else {
        // total from the miner/agent source of truth; sum per-GPU only as fallback
        // (some miners expose no per-GPU breakdown, e.g. onezerominer via API)
        const totalHashrate = (data.total_hashrate_mh > 0)
            ? data.total_hashrate_mh
            : data.gpus.reduce((sum, g) => sum + (g.hashrate || 0), 0);
        gpuCountEl.textContent = data.gpus.length + ' GPU';
        speedEl.innerHTML = fmtSpeedHtml(totalHashrate);
    }
}

// Dynamic hashrate formatting: input in MH/s, output in sensible units
function fmtSpeed(mh) {
    const v = Number(mh) || 0;
    if (v >= 1e9) return (v / 1e9).toFixed(2) + ' PH/s';
    if (v >= 1e6) return (v / 1e6).toFixed(2) + ' TH/s';
    if (v >= 1e3) return (v / 1e3).toFixed(2) + ' GH/s';
    if (v > 0) return v.toFixed(2) + ' MH/s';
    return '0 MH/s';
}

// Short duration for stat boxes: input seconds, output like "3d 4h" / "5h 12m" / "42m"
function fmtDurationShort(sec) {
    sec = Math.max(0, parseInt(sec, 10) || 0);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
}

// Rig uptime arrives from /api/stats as "5h 12m" (hours are cumulative, may exceed 24):
// compact long uptimes to "3d 4h"; null/Unknown → null
function fmtUptimeShort(str) {
    if (!str || str === 'Unknown') return null;
    const m = String(str).match(/(\d+)h\s*(\d+)m/);
    if (!m) return null;
    const h = parseInt(m[1], 10), min = parseInt(m[2], 10);
    if (!isFinite(h) || !isFinite(min)) return null;
    if (h >= 24) return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
    return h + 'h ' + min + 'm';
}

// Seconds from the same "5h 12m" uptime string; null when unparseable
function uptimeSecondsFromStr(str) {
    if (!str || str === 'Unknown') return null;
    const m = String(str).match(/(\d+)h\s*(\d+)m/);
    if (!m) return null;
    const h = parseInt(m[1], 10), min = parseInt(m[2], 10);
    if (!isFinite(h) || !isFinite(min)) return null;
    return h * 3600 + min * 60;
}

// GPU health mini-cards (System Diagnostics row 3): exact Fans-tab live chips
// (thermometer + fan mk-chips, hsl speed color) compacted for the stat row
function renderGpuMiniCards(gpus) {
    const el = document.getElementById('gpuMiniCards');
    if (!el) return;
    if (!gpus || !gpus.length) {
        el.innerHTML = '<span class="text-muted small">No GPUs detected</span>';
        return;
    }
    const speedColor = v => {
        const h = Math.round(130 - v * 1.3);
        return ' style="color:hsl(' + h + ',85%,70%);border-color:hsla(' + h + ',85%,60%,0.45);background:hsla(' + h + ',85%,60%,0.08);"';
    };
    el.innerHTML = gpus.map(g => {
        const idx = (g.index !== undefined && g.index !== null) ? g.index : 0;
        const t = g.temp, f = g.fan;
        const hasT = t !== null && t !== undefined && t !== '' && !isNaN(t);
        const hasF = f !== null && f !== undefined && f !== '' && !isNaN(f);
        const fanOn = hasF && Number(f) > 0;
        return '<div class="af-live-col" title="GPU' + idx + (g.name ? ' · ' + escapeHtml(g.name) : '') + '">' +
            '<span class="af-live-gpu">GPU' + idx + '</span>' +
            '<span class="mk-chip mk-temp"><i class="bi bi-thermometer-half"></i> ' + (hasT ? afEsc(t) + '&deg;C' : '&mdash;') + '</span>' +
            '<span class="mk-chip' + (fanOn ? '' : ' mk-off') + '"' + (fanOn ? speedColor(Number(f)) : '') + '><i class="bi bi-fan"></i> ' + (hasF ? afEsc(f) + '%' : '&mdash;') + '</span>' +
        '</div>';
    }).join('');
}

function fmtSpeedHtml(mh) {
    return '<span class="text-primary-gradient fw-bold">' + fmtSpeed(mh) + '</span>';
}

// Gradient color helpers for stat-box values (System Diagnostics / Cluster / CPU):
// temperature follows HiveOS-ish thresholds (cool <70 green / warm 70-80 amber / hot >=80 red),
// fan speed reuses the live-chip green→red hue scale (hsl(130 - v*1.3))
function tempGradientClass(t) {
    t = Number(t);
    if (!isFinite(t)) return 'text-secondary-gradient';
    if (t >= 80) return 'text-danger-gradient';
    if (t >= 70) return 'text-amber-gradient';
    return 'text-success-gradient';
}

function fanSpeedGradientStyle(v) {
    v = Math.max(0, Math.min(100, Number(v) || 0));
    // Hue floor (customer review): the pleasant orange-leaning yellow (h=52) is the
    // MINIMUM — below 40% it stays there; above 40% it deepens orange -> red,
    // reaching h=0 at 100% (the old 130-v*1.3 scale read too light/green at 40%)
    const h = v <= 40 ? 52 : Math.round(52 * (1 - (v - 40) / 60));
    return 'background:linear-gradient(135deg,hsl(' + h + ',85%,64%) 0%,hsl(' + Math.max(0, h - 25) + ',85%,50%) 100%);' +
        '-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;';
}

// Fill a fan-speed stat value: running → dynamic hue gradient, 0/off → dim slate
function setFanStatValue(el, text, v) {
    el.textContent = text;
    if (!v || isNaN(Number(v)) || Number(v) <= 0) {
        el.removeAttribute('style');
        el.className = 'stat-value text-secondary-gradient';
    } else {
        el.style.cssText = fanSpeedGradientStyle(v);
        el.className = 'stat-value';
    }
}

document.addEventListener('DOMContentLoaded', function() {
    // 1. Theme Toggle Logic
    const htmlElement = document.documentElement;
    const themeToggleBtn = document.getElementById('themeToggleBtn');
    const themeToggleIcon = document.getElementById('themeToggleIcon');

    // Retrieve saved theme or default to dark
    const savedTheme = localStorage.getItem('theme') || 'dark';
    setTheme(savedTheme);

    themeToggleBtn.addEventListener('click', () => {
        const currentTheme = htmlElement.getAttribute('data-bs-theme');
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
        setTheme(newTheme);
    });

    function setTheme(theme) {
        htmlElement.setAttribute('data-bs-theme', theme);
        localStorage.setItem('theme', theme);
        
        if (theme === 'dark') {
            themeToggleIcon.className = 'bi bi-moon-stars-fill';
            themeToggleBtn.classList.remove('btn-light');
            themeToggleBtn.classList.add('btn-dark');
        } else {
            themeToggleIcon.className = 'bi bi-sun-fill';
            themeToggleBtn.classList.remove('btn-dark');
            themeToggleBtn.classList.add('btn-light');
        }
    }

    // 2. Authentication Login Handler
    const loginForm = document.getElementById('loginForm');
    const loginOverlay = document.getElementById('loginOverlay');
    const loginError = document.getElementById('loginError');
    const revertBtn = document.getElementById('revertSettingsBtn');

    // Start clean: browsers (incl. Firefox session restore) may re-fill the
    // login field on reload — clear it now and whenever the page is re-shown
    const loginPasswordInput = document.getElementById('loginPassword');
    const wipeLoginField = () => { loginPasswordInput.value = ''; };
    wipeLoginField();
    window.addEventListener('pageshow', wipeLoginField);

    loginForm.addEventListener('submit', async function(e) {
        e.preventDefault();
        const password = document.getElementById('loginPassword').value.trim();
        
        const submitBtn = loginForm.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Verifying...`;
        
        try {
            const response = await fetch('/api/login', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ password: password })
            });
            const data = await response.json();
            
            if (response.ok && data.success) {
                csrfToken = data.csrf_token;
                loginOverlay.classList.add('d-none');
                loginError.classList.add('d-none');
                // Wipe the field: a refresh must never restore a stale password
                document.getElementById('loginPassword').value = '';
                showToast("Authorized successfully!", true);
                fetchStats();
                loadClusterData();
                loadAccessList();
            } else {
                loginError.classList.remove('d-none');
                document.getElementById('loginPassword').value = '';
            }
        } catch (error) {
            console.error("Authentication failed:", error);
            showToast("Network error during authorization check.", false);
        } finally {
            submitBtn.disabled = false;
            submitBtn.innerHTML = "Authorize Session";
        }
    });

    // 3. Rollback Backup Configurations Handler
    revertBtn.addEventListener('click', async function() {
        if (!confirm("Are you sure you want to revert all GPU settings to the last saved stable backup? This will restore files and apply them to the system.")) {
            return;
        }
        
        revertBtn.disabled = true;
        const icon = revertBtn.querySelector('i');
        icon.className = 'bi bi-arrow-counterclockwise spin-animation';
        
        try {
            const response = await apiFetch('/api/revert', {
                method: 'POST',
                headers: {
                    'X-CSRF-Token': csrfToken
                }
            });
            const data = await response.json();
            
            if (response.ok && data.success) {
                showToast(data.message, true);
                fetchStats();
            } else {
                showToast(data.message || "Failed to restore backups.", false);
            }
        } catch (error) {
            console.error("Rollback failed:", error);
            showToast("Network error trying to restore backup.", false);
        } finally {
            revertBtn.disabled = false;
            icon.className = 'bi bi-arrow-counterclockwise';
        }
    });

    // Toggle Huge Pages Handler
    const toggleHpBtn = document.getElementById('toggleHugepagesBtn');
    toggleHpBtn.addEventListener('click', async function() {
        const currentStatus = document.getElementById('hugePagesStatus').textContent.trim();
        const enable = currentStatus !== "Enabled";
        
        toggleHpBtn.disabled = true;
        const icon = toggleHpBtn.querySelector('i');
        icon.className = 'bi bi-gear-fill spin-animation';
        
        try {
            const response = await apiFetch('/api/hugepages', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify({ enable: enable })
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
                fetchStats();
            } else {
                showToast(data.message || "Failed to configure Huge Pages.", false);
            }
        } catch (error) {
            console.error("Huge Pages toggle failed:", error);
            showToast("Network error trying to toggle Huge Pages.", false);
        } finally {
            toggleHpBtn.disabled = false;
            icon.className = 'bi bi-gear-fill';
        }
    });

    // Miner Control Helper
    async function sendMinerControl(action, buttonId) {
        const btn = document.getElementById(buttonId);
        const originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Sending...`;
        
        try {
            const response = await apiFetch('/api/miner/control', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify({ action: action })
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
                fetchStats();
            } else {
                showToast(data.message || `Failed to ${action} miner.`, false);
            }
        } catch (error) {
            console.error(`Miner control error (${action}):`, error);
            showToast(`Network error attempting to ${action} miner.`, false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
        }
    }

    document.getElementById('minerStartBtn').addEventListener('click', () => sendMinerControl('start', 'minerStartBtn'));
    document.getElementById('minerStopBtn').addEventListener('click', () => {
        if (confirm("Are you sure you want to STOP mining operations on this rig?")) {
            sendMinerControl('stop', 'minerStopBtn');
        }
    });
    document.getElementById('minerRestartBtn').addEventListener('click', () => sendMinerControl('restart', 'minerRestartBtn'));

    // 4. Poll for GPU Stats and Rig Config
    fetchStats(); // Initial load
    loadFsheets(); // Flight sheets + wallets
    loadFans(); // Extra fan detection
    loadClusterData(); // Cluster rigs + jump library
    checkUpdate(); // Initial check for dashboard updates on GitHub
    const updateInterval = setInterval(checkUpdate, 600000); // Check updates every 10m
    setInterval(updateLastSyncDisplay, 1000); // Live Last Sync clock (independent of auto-refresh)
    setupAutoRefreshMenus(); // Per-section auto-refresh intervals (dropdowns)

    // Config source mode (header shield): refresh states on every open,
    // cheap self-only status right after the cluster data arrives
    const guardDropdownEl = document.getElementById('guardModeDropdown');
    if (guardDropdownEl) {
        guardDropdownEl.addEventListener('show.bs.dropdown', () => loadGuardStates(false));
        // Rows may have been rendered while the menu was hidden (initial
        // cluster fetch) — align the columns in the same frame the menu
        // appears, instead of waiting for the states refetch to re-render
        guardDropdownEl.addEventListener('shown.bs.dropdown', alignGuardColumns);
    }
    const guardInfoIcon = document.getElementById('guardInfoIcon');
    if (guardInfoIcon && window.bootstrap) {
        new bootstrap.Tooltip(guardInfoIcon, { customClass: 'guard-tip', html: true });
    }

    // Home Assistant menu: refresh on every open + modal wiring
    const haDropdownEl = document.getElementById('haDropdown');
    if (haDropdownEl) {
        haDropdownEl.addEventListener('show.bs.dropdown', () => refreshHaMenu(false));
        haDropdownEl.addEventListener('shown.bs.dropdown', alignHaColumns);
        const haSettingsBtn = document.getElementById('haSettingsBtn');
        if (haSettingsBtn) {
            haSettingsBtn.addEventListener('click', (e) => { e.stopPropagation(); openHaConnectModal(); });
            haSettingsBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openHaConnectModal(); } });
        }
        const haConnectBtn = document.getElementById('haConnectBtn');
        if (haConnectBtn) haConnectBtn.addEventListener('click', openHaConnectModal);
        const haShareBtn = document.getElementById('haShareBtn');
        if (haShareBtn) haShareBtn.addEventListener('click', shareHaConfig);
        const haSaveBtn = document.getElementById('haSaveConfigBtn');
        if (haSaveBtn) haSaveBtn.addEventListener('click', saveHaConfig);
        const haTestBtn = document.getElementById('haTestBtn');
        if (haTestBtn) haTestBtn.addEventListener('click', testHaConnection);
        document.getElementById('haConnectModal').addEventListener('hidden.bs.modal', () => {
            refreshHaMenu();
        });
    }

    // Manual Refresh button
    const refreshBtn = document.getElementById('refreshStatsBtn');
    refreshBtn.addEventListener('click', () => {
        refreshBtn.disabled = true;
        const icon = refreshBtn.querySelector('i');
        icon.className = 'bi bi-arrow-clockwise spin-animation';
        
        fetchStats().finally(() => {
            setTimeout(() => {
                refreshBtn.disabled = false;
                icon.className = 'bi bi-arrow-clockwise';
            }, 800);
        });
    });

    // Hardware view switch: discrete GPUs vs CPU integrated graphics
    document.getElementById('showGpusBtn').addEventListener('click', () => switchHardwareTab(true));
    document.getElementById('showIgpusBtn').addEventListener('click', () => switchHardwareTab(false));

    // All-GPU overclock dialog: opens over the page from the toolbar button
    document.getElementById('ocAllToggleBtn').addEventListener('click', () => {
        bootstrap.Modal.getOrCreateInstance(document.getElementById('ocAllContainer')).show();
    });
    document.getElementById('ocAllContainer').addEventListener('show.bs.modal', () => {
        ocAllOpen = true;
        updateOcAllToggleStyle();
    });
    document.getElementById('ocAllContainer').addEventListener('hidden.bs.modal', () => {
        ocAllOpen = false;
        updateOcAllToggleStyle();
    });

    // Dashboard section tabs (GPUs / Wallets / Flight Sheets)
    document.getElementById('dashTabGpusBtn').addEventListener('click', () => showDashTab('gpus'));
    document.getElementById('dashTabFansBtn').addEventListener('click', () => showDashTab('fans'));
    document.getElementById('dashTabWalletsBtn').addEventListener('click', () => showDashTab('wallets'));
    document.getElementById('dashTabFsheetsBtn').addEventListener('click', () => showDashTab('fsheets'));
    document.getElementById('dashTabPresetsBtn').addEventListener('click', () => showDashTab('presets'));
    document.getElementById('dashTabServicesBtn').addEventListener('click', () => showDashTab('services'));
    document.getElementById('dashTabStatsBtn').addEventListener('click', () => showDashTab('stats'));
    document.getElementById('dashTabUpdatesBtn').addEventListener('click', () => showDashTab('updates'));

    // GPU Fans tab (1:1 copy of the HiveOS worker Autofan page)
    document.getElementById('afTableModeBtn').addEventListener('click', () => {
        document.getElementById('afTableModeView').classList.remove('d-none');
        document.getElementById('afAdvancedModeView').classList.add('d-none');
        document.getElementById('afTableModeBtn').classList.replace('btn-outline-primary', 'btn-primary');
        document.getElementById('afAdvancedModeBtn').classList.replace('btn-primary', 'btn-outline-primary');
        // both views share one state - re-render so unsaved edits stay visible
        renderAfTable();
    });
    document.getElementById('afAdvancedModeBtn').addEventListener('click', () => {
        document.getElementById('afAdvancedModeView').classList.remove('d-none');
        document.getElementById('afTableModeView').classList.add('d-none');
        document.getElementById('afAdvancedModeBtn').classList.replace('btn-outline-primary', 'btn-primary');
        document.getElementById('afTableModeBtn').classList.replace('btn-primary', 'btn-outline-primary');
        renderAfAdvanced();
    });
    document.getElementById('afEnabledSwitch').addEventListener('change', afSetEnabledVisibility);
    document.getElementById('afCriticalAction').addEventListener('change', function() {
        document.getElementById('afCriticalActionAdv').value = this.value;
    });
    document.getElementById('afCriticalActionAdv').addEventListener('change', function() {
        document.getElementById('afCriticalAction').value = this.value;
    });
    document.getElementById('afSaveBtn').addEventListener('click', async function() {
        const payload = afCollectPayload();
        if (!payload) return;
        const btn = this;
        btn.disabled = true;
        const orig = btn.innerHTML;
        btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i>';
        try {
            const response = await apiFetch('/api/autofan/save-all', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify(payload)
            });
            const data = await response.json();
            showToast(data.message || (data.success ? 'AutoFan settings saved.' : 'Failed to save AutoFan settings.'), !!data.success);
            if (data.success) {
                await loadAutofan();
                fetchStats();
            }
        } catch (e) {
            showToast('Network error saving AutoFan settings.', false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = orig;
        }
    });
    document.getElementById('afResetBtn').addEventListener('click', () => {
        // Reset the table to the default values (Auto mode, Static 80,
        // Min 30 / Max 100 / Target Core 60 / Target MEM 90 / Critical 70);
        // press Apply to apply them to the rig
        if (!window._af) return;
        window._af.items = (window._af.items || []).map(it => Object.assign({ index: it.index }, AF_DEFAULTS));
        afApplyState(window._af);
    });

    // CPU mining settings modal save handler
    document.getElementById('cpuSettingsSaveBtn').addEventListener('click', async function() {
        const enable = document.getElementById('cpuHugepagesSelect').value === 'enable';
        const btn = this;
        btn.disabled = true;
        const origHTML = btn.innerHTML;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Applying...`;
        
        try {
            const response = await apiFetch('/api/hugepages', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify({ enable: enable })
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
                fetchStats();
                bootstrap.Modal.getInstance(document.getElementById('cpuSettingsModal')).hide();
            } else {
                showToast(data.message || "Failed to configure Huge Pages.", false);
            }
        } catch (error) {
            console.error("Huge Pages toggle failed:", error);
            showToast("Network error trying to toggle Huge Pages.", false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHTML;
        }
    });

    // 5. Form Submit Handlers for Overclocking
    document.getElementById('nvOcForm').addEventListener('submit', function(e) {
        e.preventDefault();
        submitOverclock(this, 'nvOcModal');
    });

    document.getElementById('amdOcForm').addEventListener('submit', function(e) {
        e.preventDefault();
        submitOverclock(this, 'amdOcModal');
    });

    document.getElementById('ocAllApplyBtn').addEventListener('click', function() {
        submitAllOverclock();
    });

    // Any manual edit marks the card dirty — auto-refresh stops overwriting fields
    document.querySelectorAll('#ocAllContainer input').forEach(el => {
        el.addEventListener('input', () => { window._ocAllDirty = true; });
        el.addEventListener('change', () => { window._ocAllDirty = true; });
    });

    // Apply update trigger
    const applyUpdateBtn = document.getElementById('applyUpdateBtn');
    applyUpdateBtn.addEventListener('click', async function() {
        const passwordInput = document.getElementById('updateVerificationPin');
        const password = passwordInput.value.trim();
        if (!password) {
            showToast("Please enter your access password to confirm the update.", false);
            return;
        }
        
        if (!confirm("Are you sure you want to pull the latest updates from GitHub and restart the local dashboard? Rigs configurations will reset to main branch head.")) {
            return;
        }
        
        const overlay = document.getElementById('updateOverlay');
        overlay.classList.remove('d-none');
        overlay.classList.add('d-flex');
        
        try {
            const response = await apiFetch('/api/update/pull', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify({ password: password })
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
                setTimeout(() => {
                    window.location.reload();
                }, 6000);
            } else {
                overlay.classList.remove('d-flex');
                overlay.classList.add('d-none');
                showToast(data.message || "Failed to pull update.", false);
            }
        } catch (error) {
            console.error("Update pull failed:", error);
            overlay.classList.remove('d-flex');
            overlay.classList.add('d-none');
            showToast("Network error trying to pull update.", false);
        }
    });

    // Cluster Update card
    const cuRefreshBtn = document.getElementById('cuRefreshBtn');
    cuRefreshBtn.addEventListener('click', async () => {
        cuRefreshBtn.disabled = true;
        const icon = cuRefreshBtn.querySelector('i');
        icon.className = 'bi bi-arrow-clockwise spin-animation';
        await Promise.all([refreshClusterUpdate(), checkUpdate()]); // table + top banner
        setTimeout(() => {
            cuRefreshBtn.disabled = false;
            icon.className = 'bi bi-arrow-clockwise';
        }, 600);
    });
    // Per-component "select all" checkboxes (Panel / GPU Drivers / Hive OS / Packages)
    CU_COMPONENTS.forEach(comp => {
        const box = document.getElementById('cuAll' + comp.charAt(0).toUpperCase() + comp.slice(1));
        if (!box) return;
        box.addEventListener('change', function() {
            const rigs = (clusterData && clusterData.rigs) || [];
            rigs.forEach(r => {
                if (!(r.is_self || r.online)) return;
                const pair = cuPair(r.id, comp);
                if (this.checked) cuChecked.add(pair); else cuChecked.delete(pair);
            });
            renderCuRows();
        });
    });
    document.getElementById('cuUpdateBtn').addEventListener('click', runClusterUpdate);
    document.getElementById('cuTbody').addEventListener('change', (e) => {
        const box = e.target.closest('.cu-comp-check');
        if (!box) return;
        const pair = cuPair(box.dataset.rig, box.dataset.comp);
        if (box.checked) cuChecked.add(pair); else cuChecked.delete(pair);
        syncCuSelectAllBoxes();
    });
    document.getElementById('cuDriverSearch').addEventListener('input', renderCuDriverRows);

    // Reboot / Shutdown bindings (act on the rig selected in the header dropdown)
    document.getElementById('rigRebootBtn').addEventListener('click', async () => {
        if (confirm("Are you sure you want to REBOOT " + getRigName(currentRigId) + "? Mining operations will be suspended during reboot.")) {
            sendSystemPowerAction('/api/system/reboot', 'rigRebootBtn');
        }
    });
    
    document.getElementById('rigShutdownBtn').addEventListener('click', async () => {
        if (confirm("Are you sure you want to SHUTDOWN " + getRigName(currentRigId) + "? Power will be cut from the hardware.")) {
            sendSystemPowerAction('/api/system/shutdown', 'rigShutdownBtn');
        }
    });
    
    // Emergency Overclock Reset trigger
    document.getElementById('emergencyResetClocksBtn').addEventListener('click', async () => {
        if (!confirm("WARNING: This will instantly clear all GPU overclock values (clocks, fans, voltages, power limits) to factory stock configurations. Stabilize rig now?")) {
            return;
        }
        
        const btn = document.getElementById('emergencyResetClocksBtn');
        const origHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Resetting...`;
        
        try {
            const res = await apiFetch('/api/overclock/reset', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                }
            });
            const data = await res.json();
            if (res.ok && data.success) {
                showToast(data.message, true);
                fetchStats();
            } else {
                showToast(data.message || "Failed to reset clocks.", false);
            }
        } catch (e) {
            console.error(e);
            showToast("Network error trying to reset clocks.", false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHTML;
        }
    });

    // Background Services control triggers
    document.querySelectorAll('.service-ctrl-btn').forEach(btn => {
        btn.addEventListener('click', async function() {
            const service = this.dataset.service;
            const action = this.dataset.action;
            
            if (!confirm(`Are you sure you want to ${action} the '${service}' service daemon?`)) {
                return;
            }
            
            this.disabled = true;
            const origHTML = this.innerHTML;
            this.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>`;
            
            try {
                const res = await apiFetch('/api/services/control', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-CSRF-Token': csrfToken
                    },
                    body: JSON.stringify({ service, action })
                });
                const data = await res.json();
                if (res.ok && data.success) {
                    showToast(data.message, true);
                    if (service === 'hiveos-local') {
                        setTimeout(() => { window.location.reload(); }, 3500);
                    }
                } else {
                    showToast(data.message || "Failed to control service.", false);
                }
            } catch (e) {
                console.error(e);
                showToast("Network error communicating with service manager.", false);
            } finally {
                this.disabled = false;
                this.innerHTML = origHTML;
            }
        });
    });
    
    // Flight Sheets builder + Wallets tab (cloud-style)
    window._fsBuilderItems = [{}];
    loadCatalog();
    rebuildFsItemsContainer();
    document.getElementById('saveFsheetForm').addEventListener('submit', saveFsheetFromBuilder);
    document.getElementById('fsAddMinerBtn').addEventListener('click', () => builderAddRow({}));
    document.getElementById('fsAddSheetBtn').addEventListener('click', openFsBuilder);
    document.getElementById('fsResetBuilderBtn').addEventListener('click', closeFsBuilder);
    document.getElementById('fsMinerCfgApplyBtn').addEventListener('click', applyFsMinerCfgFromModal);
    document.getElementById('fsMinerCfgClearBtn').addEventListener('click', clearFsMinerCfgModal);
    setupFsChips();
    setupFsheetsContainer();
    setupWalletsContainer();
    const fsItems = document.getElementById('fsItemsContainer');
    fsItems.addEventListener('change', onFsRowChange);
    fsItems.addEventListener('input', onFsRowInput);
    fsItems.addEventListener('focusin', function(e) {
        if (e.target.classList.contains('fs-pool')) updatePoolDatalist();
    });
    fsItems.addEventListener('click', function(e) {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        if (btn.dataset.action === 'remove-item') {
            const row = btn.closest('.fs-item-row');
            const idx = parseInt(row.dataset.idx, 10);
            (window._fsBuilderItems || []).splice(idx, 1);
            if (!window._fsBuilderItems.length) window._fsBuilderItems = [{}];
            rebuildFsItemsContainer();
        } else if (btn.dataset.action === 'wallet-add') {
            const row = btn.closest('.fs-item-row');
            const coin = row ? row.querySelector('.fs-coin').value.trim().toUpperCase() : '';
            showWalletModal({ coin: coin });
        } else if (btn.dataset.action === 'miner-setup') {
            openFsMinerCfgModal(btn.closest('.fs-item-row'));
        }
    });
    document.getElementById('walletAddBtn').addEventListener('click', () => showWalletModal(null));
    document.getElementById('walletEditSaveBtn').addEventListener('click', saveWalletFromModal);
    document.getElementById('walletsRefreshBtn').addEventListener('click', () => renderWallets());
    document.getElementById('fsheetsRefreshBtn').addEventListener('click', () => loadFsheets());
    document.getElementById('importFsheetsBtn').addEventListener('click', () => {
        document.getElementById('fsheetImportText').value = '';
        bootstrap.Modal.getOrCreateInstance(document.getElementById('fsheetImportModal')).show();
    });
    document.getElementById('fsheetImportFile').addEventListener('change', function() {
        const file = this.files && this.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => { document.getElementById('fsheetImportText').value = reader.result; };
        reader.readAsText(file);
    });
    document.getElementById('fsheetImportClipboardBtn').addEventListener('click', importFromClipboard);
    document.getElementById('fsheetImportSaveBtn').addEventListener('click', importFsheets);
    document.getElementById('fansRefreshBtn').addEventListener('click', function() {
        const btn = this;
        const icon = btn.querySelector('i');
        btn.disabled = true;
        icon.className = 'bi bi-arrow-clockwise spin-animation';
        loadFans().finally(() => {
            setTimeout(() => {
                btn.disabled = false;
                icon.className = 'bi bi-arrow-clockwise';
            }, 600);
        });
    });

    // Diagnostics modal bindings
    const diagModalEl = document.getElementById('diagModal');
    const diagModal = new bootstrap.Modal(diagModalEl);
    
    document.getElementById('openDiagBtn').addEventListener('click', () => {
        diagModal.show();
    });
    
    document.getElementById('runDiagBtn').addEventListener('click', runDiagnostics);
    diagModalEl.addEventListener('shown.bs.modal', runDiagnostics);
    
    async function sendSystemPowerAction(endpoint, btnId) {
        const btn = document.getElementById(btnId);
        const originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Sending...`;
        
        try {
            // apiFetch routes to the selected rig (local or via SSH proxy)
            const response = await apiFetch(endpoint, {
                method: 'POST',
                headers: { 'X-CSRF-Token': csrfToken }
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(getRigName(currentRigId) + ': ' + data.message, true);
            } else {
                showToast(data.message || "Power command failed.", false);
            }
        } catch (error) {
            console.error("Power action failed:", error);
            showToast("Network error executing power command.", false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
        }
    }

    // Miner logs viewer
    const logModal = document.getElementById('minerLogModal');
    let logPollInterval = null;
    
    document.getElementById('viewMinerLogBtn').addEventListener('click', () => {
        const modal = new bootstrap.Modal(logModal);
        modal.show();
    });
    
    logModal.addEventListener('shown.bs.modal', () => {
        fetchMinerLog();
        logPollInterval = setInterval(fetchMinerLog, 2000);
    });
    
    logModal.addEventListener('hidden.bs.modal', () => {
        if (logPollInterval) {
            clearInterval(logPollInterval);
            logPollInterval = null;
        }
    });
    
    async function fetchMinerLog() {
        try {
            const response = await apiFetch('/api/miner/log');
            if (response.status === 401) return;
            const data = await response.json();
            
            const consoleEl = document.getElementById('minerLogConsole');
            if (response.ok && data.success) {
                document.getElementById('activeMinerLogName').textContent = data.miner.toUpperCase();
                consoleEl.textContent = data.log || "Log file is currently empty.";
                consoleEl.scrollTop = consoleEl.scrollHeight;
            } else {
                consoleEl.textContent = "Error: " + (data.message || "Failed to read logs.");
            }
        } catch (error) {
            document.getElementById('minerLogConsole').textContent = "Failed to reach backend API for logs.";
        }
    }

    // Watchdog form submit
    document.getElementById('watchdogForm').addEventListener('submit', async function(e) {
        e.preventDefault();
        const btn = this.querySelector('button[type="submit"]');
        btn.disabled = true;

        const unitMult = parseFloat(document.getElementById('wdUnit').value) || 1;
        const unitVal = parseFloat(document.getElementById('wdMinHashrate').value) || 0;
        const payload = {
            wd_enabled: document.getElementById('wdEnabled').value,
            wd_min_hashrate: unitVal * unitMult // canonical kH/s
        };
        
        try {
            const response = await apiFetch('/api/watchdog', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify(payload)
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
            } else {
                showToast(data.message || "Failed to save watchdog.", false);
            }
        } catch (error) {
            showToast("Network error saving watchdog.", false);
        } finally {
            btn.disabled = false;
        }
    });

    // Hardware watchdog switch (kernel-freeze auto-reset, systemd RuntimeWatchdogSec)
    document.getElementById('swdtSwitch').addEventListener('change', async function() {
        const sw = this;
        const enable = sw.checked;
        sw.disabled = true;
        try {
            const res = await apiFetch('/api/syswatchdog', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify({ enabled: enable })
            });
            const data = await res.json();
            if (res.ok && data.success) {
                showToast(data.message || 'Saved.', true);
            } else {
                showToast(data.message || 'Failed to toggle hardware watchdog.', false);
            }
        } catch (error) {
            showToast('Network error toggling hardware watchdog.', false);
        } finally {
            loadHardwareWatchdog();
        }
    });

    // AutoFan is saved through the "Apply" button (afSaveBtn);
    // no separate global form submit here.

    // Save OC Preset form (inside the preset modal): the same all-GPU overclock
    // fields as the rig's "Set settings for all GPUs" card, stored as a named
    // preset; the Edit button in the list opens the same dialog for updating
    window._ocEditingId = '';
    window._ocEditingAlgo = '';
    document.getElementById('ocPresetAddBtn').addEventListener('click', () => showOcPresetModal(null));
    document.getElementById('saveOcPresetForm').addEventListener('submit', async function(e) {
        e.preventDefault();
        const payload = collectOcFormValues();
        if (!payload) return;
        const btn = this.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
            const response = await apiFetch('/api/oc-presets/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                },
                body: JSON.stringify(payload)
            });
            const data = await response.json();
            if (response.ok && data.success) {
                showToast(data.message, true);
                setOcEditMode(null);
                bootstrap.Modal.getOrCreateInstance(document.getElementById('ocPresetModal')).hide();
                loadOcPresetsList();
            } else {
                showToast(data.message || "Failed to save OC preset.", false);
            }
        } catch (error) {
            showToast("Network error saving OC preset.", false);
        } finally {
            btn.disabled = false;
        }
    });

    // Share buttons (wallets / flight sheets / OC presets / overclock / fans)
    document.getElementById('walletShareBtn').addEventListener('click', () => openShareDialog('wallets'));
    document.getElementById('fsShareBtn').addEventListener('click', () => openShareDialog('fsheets'));
    document.getElementById('ocPresetShareBtn').addEventListener('click', () => openShareDialog('presets'));
    document.getElementById('ocAllShareBtn').addEventListener('click', () => openShareDialog('oc'));
    document.getElementById('afShareBtn').addEventListener('click', () => openShareDialog('fans'));
    document.getElementById('shareSelectNextBtn').addEventListener('click', shareSelectNext);
    document.getElementById('shareTargetsOkBtn').addEventListener('click', shareTargetsConfirm);
    document.getElementById('shareCheckBtn').addEventListener('click', function() { window.shareCheckTargets(this); });
    document.getElementById('shareAllEntities').addEventListener('change', function() {
        document.querySelectorAll('.share-entity-check').forEach(b => { b.checked = this.checked; });
        shareSyncEntityState();
    });
    document.getElementById('shareEntitiesList').addEventListener('change', function(e) {
        if (e.target.classList.contains('share-entity-check')) shareSyncEntityState();
    });
    document.getElementById('shareAllRigs').addEventListener('change', function() {
        document.querySelectorAll('.share-rig-check').forEach(b => { b.checked = this.checked; });
        shareSyncRigState();
    });
    document.getElementById('shareRigsList').addEventListener('change', function(e) {
        if (e.target.classList.contains('share-rig-check')) shareSyncRigState();
    });

    // 6. Main view routing (Cluster / SSH Accesses / Rig Dashboard)
    document.querySelectorAll('#mainNavTabs .nav-link').forEach(link => {
        link.addEventListener('click', function(e) {
            e.preventDefault();
            showView(this.dataset.view);
        });
    });

    // Change password modal
    document.getElementById('changePasswordBtn').addEventListener('click', () => {
        document.getElementById('currentPasswordInput').value = '';
        document.getElementById('newPasswordInput').value = '';
        document.getElementById('confirmPasswordInput').value = '';
        document.getElementById('applyToClusterCheck').checked = true;
        new bootstrap.Modal(document.getElementById('passwordModal')).show();
    });
    document.getElementById('passwordSaveBtn').addEventListener('click', changePassword);

    // Cluster page bindings
    document.getElementById('syncNowBtn').addEventListener('click', syncNow);
    document.getElementById('createClusterBtn').addEventListener('click', () => openClusterModal(null));
    document.getElementById('clusterModalSaveBtn').addEventListener('click', saveClusterModal);
    document.getElementById('clusterRigsSaveBtn').addEventListener('click', saveClusterRigs);

    // Access page bindings (each Refresh refreshes only its own card)
    document.getElementById('accessRefreshBtn').addEventListener('click', () => loadAccessList({routes: true}));
    document.getElementById('addAccessBtn').addEventListener('click', () => openAccessModal(null, null));
    document.getElementById('addJumpBtn').addEventListener('click', () => openJumpModal(null));
    document.getElementById('jumpRefreshBtn').addEventListener('click', () => loadAccessList({jumps: true}));
    document.getElementById('jumpTestBtn').addEventListener('click', async function() {
        const btn = this;
        const resultEl = document.getElementById('jumpTestResult');
        btn.disabled = true;
        btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Testing...';
        resultEl.textContent = '';
        const payload = {
            jump: {
                id: editingJumpId || '',
                host: document.getElementById('jumpServerHostInput').value.trim(),
                port: parseInt(document.getElementById('jumpServerPortInput').value, 10) || 22,
                user: document.getElementById('jumpServerUserInput').value.trim(),
                auth: document.getElementById('jumpServerAuthSelect').value,
                password: document.getElementById('jumpServerPasswordInput').value,
                key_path: document.getElementById('jumpServerKeyPathInput').value.trim()
            }
        };
        try {
            const response = await fetch('/api/cluster/jump/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify(payload)
            });
            const data = await response.json();
            resultEl.innerHTML = '<span class="' + (data.success ? 'text-success' : 'text-danger') + '">' +
                escapeHtml(data.message || (data.success ? 'Connection OK' : 'Connection failed')) + '</span>';
        } catch (e) {
            resultEl.innerHTML = '<span class="text-danger">Network error.</span>';
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="bi bi-plug"></i> Test Connection';
        }
    });
    document.getElementById('jumpSaveBtn').addEventListener('click', saveJumpModal);
    document.getElementById('jumpServerAuthSelect').addEventListener('change', function() {
        document.getElementById('jumpServerPasswordBlock').classList.toggle('d-none', this.value !== 'password');
        document.getElementById('jumpServerKeyBlock').classList.toggle('d-none', this.value !== 'key');
    });
    document.getElementById('importClusterBtn').addEventListener('click', clusterImportOpen);
    document.getElementById('clusterImportText').addEventListener('input', clusterImportScheduleParse);
    document.getElementById('clusterImportApplyBtn').addEventListener('click', clusterImportStart);
    document.getElementById('clusterImportCancelBtn').addEventListener('click', clusterImportCancelJob);

    // 7. Auto-refresh interval dropdowns (Off/5s/10s/30s/1m)

    // Initial view from URL hash
    const initialView = (location.hash || '').replace('#', '');
    showView(['cluster', 'accesses', 'dashboard'].includes(initialView) ? initialView : 'cluster');
});

// ---------------- Auto-refresh manager ----------------

const AUTO_REFRESH_ITEMS = [[0, 'Off'], [5, '5s'], [10, '10s'], [30, '30s'], [60, '1m']];
const autoRefreshTimers = {};
const AUTO_REFRESH_LOADERS = {
    stats: () => fetchStats(),
    accesses: () => loadAccessList({routes: true}),
    jumps: () => loadAccessList({jumps: true}),
    cluster: () => { if (activeView === 'cluster') loadClusterData(true); },
    updates: () => { if (cuTabVisible()) refreshClusterUpdate(); },
    wallets: () => { if (activeView === 'dashboard' && activeDashTab === 'wallets') renderWallets(); },
    fsheets: () => { if (activeView === 'dashboard' && activeDashTab === 'fsheets') loadFsheets(); },
    fans: () => { if (activeView === 'dashboard' && activeDashTab === 'fans') loadFans(); },
    metrics: () => { if (activeView === 'dashboard' && activeDashTab === 'stats') loadMetricsTab(); }
};

function autoRefreshDefault(target) {
    // Preserve the legacy behavior: stats and cluster data used to poll every 5s
    return (target === 'stats' || target === 'cluster') ? 5 : 0;
}

function getAutoRefreshInterval(target) {
    const v = parseInt(localStorage.getItem('autoRefresh_' + target), 10);
    return (Number.isFinite(v) && AUTO_REFRESH_ITEMS.some(x => x[0] === v)) ? v : autoRefreshDefault(target);
}

// Keep the backend sync worker in step with the Sync dropdown interval
function pushSyncInterval(seconds) {
    fetch('/api/cluster/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ sync_interval: seconds })
    }).catch(() => {});
}

function setAutoRefresh(target, seconds, skipImmediate) {
    localStorage.setItem('autoRefresh_' + target, String(seconds));
    if (autoRefreshTimers[target]) {
        clearInterval(autoRefreshTimers[target]);
        autoRefreshTimers[target] = null;
    }
    const loader = AUTO_REFRESH_LOADERS[target] || (() => {});
    if (seconds > 0) {
        // A newly picked interval takes effect at once: one refresh right now,
        // then every N seconds
        if (!skipImmediate) {
            try { loader(); } catch (e) { /* ignore */ }
        }
        autoRefreshTimers[target] = setInterval(loader, seconds * 1000);
    }
    // The Sync dropdown also defines how often the rig actually syncs with peers
    // (Off only disables UI polling; the background worker keeps its last interval)
    if (target === 'cluster' && seconds >= 5) pushSyncInterval(seconds);
}

function setupAutoRefreshMenus() {
    document.querySelectorAll('.auto-refresh-menu').forEach(menu => {
        const target = menu.dataset.target;
        if (!target || !AUTO_REFRESH_LOADERS[target]) return;
        menu.innerHTML = AUTO_REFRESH_ITEMS.map(([sec, label]) =>
            '<li><button class="dropdown-item" data-interval="' + sec + '">' + label + '</button></li>').join('');
        menu.querySelectorAll('.dropdown-item').forEach(item => {
            item.addEventListener('click', () => {
                setAutoRefresh(target, parseInt(item.dataset.interval, 10));
                paintAutoRefreshMenu(menu, target);
            });
        });
        paintAutoRefreshMenu(menu, target);
        // skipImmediate: restoring the stored interval at startup must not
        // duplicate the initial data load that already happened
        setAutoRefresh(target, getAutoRefreshInterval(target), true);
    });
}

function paintAutoRefreshMenu(menu, target) {
    const cur = getAutoRefreshInterval(target);
    menu.querySelectorAll('.dropdown-item').forEach(item => {
        item.classList.toggle('active', parseInt(item.dataset.interval, 10) === cur);
    });
    // Show the current interval inside the split caret button
    const group = menu.closest('.btn-group');
    const caret = group ? group.querySelector('.dropdown-toggle-split') : null;
    const label = (AUTO_REFRESH_ITEMS.find(x => x[0] === cur) || [0, 'Off'])[1];
    if (caret) caret.innerHTML = '<span class="ar-label">' + label + '</span><span class="visually-hidden">Auto-refresh interval</span>';
}

// Keep open dropdowns above neighboring glass cards (backdrop-filter creates
// stacking contexts, so a menu would otherwise render under the next card)
document.addEventListener('show.bs.dropdown', (e) => {
    const group = e.target.closest('.btn-group');
    if (group) group.classList.add('dd-open');
    const card = e.target.closest('.glass-card');
    if (card) card.classList.add('dd-open');
});
document.addEventListener('hidden.bs.dropdown', (e) => {
    const group = e.target.closest('.btn-group');
    if (group) group.classList.remove('dd-open');
    const card = e.target.closest('.glass-card');
    if (card) card.classList.remove('dd-open');
});

// ---------------- View routing ----------------

function showView(view) {
    activeView = view;
    document.getElementById('view-cluster').classList.toggle('d-none', view !== 'cluster');
    document.getElementById('view-accesses').classList.toggle('d-none', view !== 'accesses');
    document.getElementById('view-dashboard').classList.toggle('d-none', view !== 'dashboard');

    document.querySelectorAll('#mainNavTabs .nav-link').forEach(l => {
        l.classList.toggle('active', l.dataset.view === view);
    });

    location.hash = view;

    if (view === 'cluster') {
        loadClusterData().then(() => { if (activeView === 'cluster') refreshClusterUpdate(); });
    } else if (view === 'accesses') {
        loadAccessList();
    } else if (view === 'dashboard') {
        showDashTab(activeDashTab);
        fetchStats();
    }
}

// Switch the rig being managed in the dashboard view (self = local rig)
function switchRig(rigId) {
    // Managing the local rig is always local (no SSH proxy round-trip)
    if (rigId && clusterData && rigId === clusterData.self_id) rigId = 'self';
    if (rigId === currentRigId) return;
    currentRigId = rigId;
    activeOverclocks = {};
    window._ocAllDirty = false; // new rig -> the all-GPU OC card can re-prefill
    window._mknetUI = null; // new rig -> the 8MK_NET form reloads its config
    lastStatsData = null;
    statsRunId++; // invalidate any in-flight fetchStats of the previous rig
    updateRigScopeUi();
    fetchStats();
    loadTuningSettings();
    loadFsheets();
    renderWallets();
    loadFans();
    // Header Mode icon + dropdown states follow the newly managed rig
    updateGuardButton();
    loadGuardStates(false);
    showToast('Switched to ' + getRigName(rigId), true);
}

function getRigName(rigId) {
    if (clusterData && clusterData.rigs) {
        const target = (!rigId || rigId === 'self') ? clusterData.self_id : rigId;
        const rig = clusterData.rigs.find(r => r.id === target);
        if (rig) return rig.name;
    }
    return (!rigId || rigId === 'self') ? 'Local rig' : rigId;
}

function updateRigScopeUi() {
    // Top-bar rig selector: shows the managed rig with a REMOTE marker
    const isSelf = currentRigId === 'self' || !currentRigId;
    document.getElementById('rigScopeName').textContent = getRigName(currentRigId);
    document.getElementById('rigScopeBadge').classList.toggle('d-none', isSelf);
    renderRigScopeMenu();
    renderClusterScopeMenu();
}

function renderRigScopeMenu() {
    const menu = document.getElementById('rigScopeMenu');
    if (!menu || !clusterData || !clusterData.rigs) return;
    // When a cluster is selected in the header, show only its rigs
    const filter = (currentClusterId && currentClusterId !== 'all' && clusterData.clusters)
        ? new Set(((clusterData.clusters.find(c => c.id === currentClusterId) || {}).rig_ids) || [])
        : null;
    const items = [];
    const selfRig = clusterData.rigs.find(r => r.is_self);
    if (selfRig && (!filter || filter.has(selfRig.id))) {
        items.push('<li><button class="dropdown-item' + (currentRigId === 'self' ? ' active' : '') + '" onclick="switchRigGlobal(\'self\')">' +
            '<i class="bi bi-hdd-network me-2"></i>' + escapeHtml(selfRig.name) + ' <span class="small text-muted">(local)</span></button></li>');
        items.push('<li><hr class="dropdown-divider"></li>');
    }
    clusterData.rigs.filter(r => !r.is_self).sort(naturalRigCompare).forEach(rig => {
        if (filter && !filter.has(rig.id)) return;
        const active = currentRigId === rig.id;
        const off = !rig.online;
        items.push('<li><button class="dropdown-item' + (active ? ' active' : '') + '" ' + (off ? 'disabled' : '') +
            ' onclick="switchRigGlobal(\'' + rig.id + '\')">' +
            '<i class="bi bi-hdd-rack me-2"></i>' + escapeHtml(rig.name || rig.id) +
            (off ? ' <span class="badge bg-danger-glow text-danger ms-1">OFFLINE</span>' : '') + '</button></li>');
    });
    menu.innerHTML = items.join('') || '<li><span class="dropdown-item text-muted">No rigs</span></li>';
}

window.switchRigGlobal = function(rigId) {
    switchRig(rigId);
};

// Cluster dropdown: lists the created clusters (All rigs + each named cluster)
function renderClusterScopeMenu() {
    const menu = document.getElementById('clusterScopeMenu');
    const btnName = document.getElementById('clusterScopeName');
    if (!menu || !btnName) return;
    if (!clusterData || !clusterData.rigs) {
        menu.innerHTML = '<li><span class="dropdown-item text-muted">Loading...</span></li>';
        return;
    }
    const clusters = clusterData.clusters || [];
    const activeCl = (currentClusterId && currentClusterId !== 'all')
        ? clusters.find(c => c.id === currentClusterId) : null;
    btnName.textContent = activeCl ? activeCl.name : 'All rigs';
    const items = ['<li><h6 class="dropdown-header"><i class="bi bi-diagram-3-fill text-info me-1"></i>Clusters</h6></li>'];
    items.push('<li><button class="dropdown-item' + (!activeCl ? ' active' : '') + '" onclick="selectClusterGlobal(\'all\')">' +
        '<i class="bi bi-collection me-2"></i>All rigs <span class="small text-muted">(' + clusterData.rigs.length + ')</span></button></li>');
    clusters.forEach(cl => {
        const n = (cl.rig_ids || []).filter(id => clusterData.rigs.some(r => r.id === id)).length;
        items.push('<li><button class="dropdown-item' + (activeCl && activeCl.id === cl.id ? ' active' : '') + '" onclick="selectClusterGlobal(\'' + cl.id + '\')">' +
            '<i class="bi bi-diagram-3-fill me-2"></i>' + escapeHtml(cl.name) +
            ' <span class="small text-muted">(' + n + ')</span></button></li>');
    });
    if (!clusters.length) {
        items.push('<li><span class="dropdown-item text-muted small">No clusters yet - create one on the Cluster tab</span></li>');
    }
    menu.innerHTML = items.join('');
}

window.selectClusterGlobal = function(cid) {
    currentClusterId = (!cid || cid === 'all') ? null : cid;
    updateRigScopeUi();
};

// ---- Config source mode (Local guard / Cloud) ----
// Local mode: the rig's own panel enforces its flight sheet, fans, overclock
// and autofan (re-applied at boot and every 10 min if overwritten externally).
// Cloud mode (default): stock behavior, nothing is applied automatically.
let guardStates = {};        // rig_id -> {enabled, since, last_action, ...}
let guardStatesLoaded = false;
const guardToggleWin = {};   // rig_id -> completion time of the last toggle POST;
                             // GET responses fetched before it are stale and must not
                             // overwrite the toggle result (slow SSH-proxy round trips)

function guardModePath(rigId) {
    const rig = (clusterData && clusterData.rigs || []).find(r => r.id === rigId);
    return (rig && rig.is_self) ? '/api/guard' : '/api/remote/' + encodeURIComponent(rigId) + '/api/guard';
}

function updateGuardButton() {
    const icon = document.getElementById('guardModeIcon');
    const label = document.getElementById('guardModeLabel');
    const btn = document.getElementById('guardModeBtn');
    if (!icon || !btn) return;
    if (label) label.textContent = 'Mode';
    let rig = null;
    if (clusterData && clusterData.rigs) {
        const target = (!currentRigId || currentRigId === 'self') ? clusterData.self_id : currentRigId;
        rig = clusterData.rigs.find(r => r.id === target) || null;
    }
    const st = rig ? guardStates[rig.id] : null;
    const on = !!(st && st.enabled);
    const name = rig ? (rig.name || rig.id) : 'rig';
    // Same icon language as the dropdown: cloud = Cloud mode, shield = Local mode
    icon.className = on ? 'bi bi-shield-lock text-success'
                        : 'bi bi-cloud ' + (st ? 'text-info' : 'text-muted');
    btn.classList.toggle('guard-btn-local', on);
    btn.classList.toggle('guard-btn-cloud', !on && !!st);
    btn.title = on
        ? name + ': Local mode — settings enforced by this panel (re-applied at boot and every 10 min)'
        : name + ': Cloud mode — default behavior, nothing enforced';
}

// Mode icon for a cluster rig card (cloud = Cloud mode, shield = Local mode)
function guardModeIconHtml(rigId) {
    const st = guardStates[rigId];
    const on = !!(st && st.enabled);
    const cls = on ? 'bi-shield-lock text-success' : 'bi-cloud ' + (st ? 'text-info' : 'text-muted');
    const title = on ? 'Local mode — settings enforced (boot + every 10 min)'
                     : 'Cloud mode — default, nothing enforced';
    return '<i class="bi ' + cls + ' rig-mode-icon" title="' + title + '"></i>';
}

function renderGuardMenu() {
    const list = document.getElementById('guardRigList');
    if (!list) return;
    if (!clusterData || !clusterData.rigs || !clusterData.rigs.length) {
        list.innerHTML = '<div class="text-muted small px-3 py-2">No rigs in the cluster yet.</div>';
        updateGuardButton();
        return;
    }
    if (!guardStatesLoaded) {
        list.innerHTML = '<div class="text-center py-3"><div class="spinner-border spinner-border-sm text-primary" role="status"></div></div>';
        return;
    }
    const rigs = clusterData.rigs.slice().sort(naturalRigCompare);
    list.innerHTML = rigs.map(r => {
        const st = guardStates[r.id];
        const on = !!(st && st.enabled);
        const online = r.is_self || !!r.online;
        const cloudCls = on ? 'text-muted' : (st ? 'text-info' : 'text-muted');
        const badge = r.is_self
            ? '<span class="badge bg-success-glow border border-success text-success small">THIS RIG</span>' +
              (online ? '' : ' <span class="badge bg-danger-glow border border-danger text-danger small">OFFLINE</span>')
            : (online
                ? '<span class="badge bg-success-glow border border-success text-success small"><span class="pulse-indicator"></span>ONLINE</span>'
                : '<span class="badge bg-danger-glow border border-danger text-danger small">OFFLINE</span>');
        return '<div class="guard-rig-row" data-rig="' + escapeHtml(r.id) + '">' +
            '<div class="guard-rig-name">' + escapeHtml(r.name || r.id) + '</div>' +
            '<div class="guard-rig-badges">' + badge + '</div>' +
            '<div class="guard-switch-wrap">' +
                '<i class="bi bi-cloud guard-side-icon ' + cloudCls + '" title="Cloud"></i>' +
                '<div class="form-check form-switch mb-0">' +
                    '<input class="form-check-input" type="checkbox" role="switch" ' + (on ? 'checked' : '') + (online ? '' : ' disabled') +
                    ' title="' + (online ? 'Switch config source: Local (enforced) / Cloud (default)' : 'Rig is offline') + '"' +
                    ' onchange="toggleGuardMode(\'' + r.id + '\', this)">' +
                '</div>' +
                '<i class="bi bi-shield-lock guard-side-icon' + (on ? ' text-success' : ' text-muted') + '" title="Local"></i>' +
            '</div>' +
        '</div>';
    }).join('');
    alignGuardColumns();
    updateGuardButton();
}

// Badge column hugs the names: fix every name cell to the widest name, so
// badges line up in one column; the badge column itself is sized to the
// widest badge (badges stay centered in it), keeping the visible
// name->badge gap at its minimum (half the badge->cloud gap).
// Needs real geometry: inside a display:none dropdown every offsetWidth is 0,
// which would collapse the columns to zero width and stack the badges on the
// switches (first-open glitch). Skip while hidden; shown.bs.dropdown runs
// this the moment the menu becomes visible.
function alignGuardColumns() {
    const menu = document.getElementById('guardModeMenu');
    if (menu && !menu.classList.contains('show')) return;
    const list = document.getElementById('guardRigList');
    if (!list) return;
    const names = list.querySelectorAll('.guard-rig-name');
    if (!names.length) return;
    let maxNameW = 0;
    names.forEach(n => { maxNameW = Math.max(maxNameW, n.offsetWidth); });
    if (!maxNameW) return; // still hidden or not laid out — nothing to align
    names.forEach(n => { n.style.minWidth = maxNameW + 'px'; });
    const badgeCols = list.querySelectorAll('.guard-rig-badges');
    let maxBadgeW = 0;
    badgeCols.forEach(b => { maxBadgeW = Math.max(maxBadgeW, b.scrollWidth); });
    badgeCols.forEach(b => { b.style.width = maxBadgeW + 'px'; });
}

async function loadGuardStates(selfOnly = false) {
    const rigs = clusterData && clusterData.rigs ? clusterData.rigs.slice() : [];
    if (!rigs.length) { renderGuardMenu(); return; }
    const targets = selfOnly ? rigs.filter(r => r.is_self) : rigs;
    if (!selfOnly && !guardStatesLoaded) renderGuardMenu(); // spinner on first open
    const issuedAt = Date.now();
    await Promise.allSettled(targets.map(async r => {
        try {
            const res = await fetch(guardModePath(r.id), { signal: AbortSignal.timeout(15000) });
            if (!res.ok) return;
            const data = await res.json();
            if (data && data.success && data.guard) {
                if ((guardToggleWin[r.id] || 0) > issuedAt) return; // toggle finished while this GET was in flight
                guardStates[r.id] = data.guard;
            }
        } catch (e) { /* unreachable rig: keep the previous state */ }
    }));
    if (selfOnly) {
        updateGuardButton();
    } else {
        guardStatesLoaded = true;
        renderGuardMenu();
    }
}

async function toggleGuardMode(rigId, checkbox) {
    const enable = checkbox.checked;
    const rig = (clusterData && clusterData.rigs || []).find(r => r.id === rigId);
    const name = rig ? (rig.name || rig.id) : rigId;
    guardToggleWin[rigId] = Number.MAX_SAFE_INTEGER; // block stale GETs until this POST resolves
    checkbox.disabled = true;
    try {
        const res = await fetch(guardModePath(rigId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ enabled: enable })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            guardStates[rigId] = data.guard || { enabled: enable };
            showToast(enable
                ? 'Local mode enabled on ' + name + ' - current settings captured and will be enforced (boot + every 10 min).'
                : 'Cloud mode on ' + name + ' - nothing is enforced automatically (default behavior).', true);
        } else {
            checkbox.checked = !enable;
            showToast(data.message || ('Failed to switch mode on ' + name + '.'), false);
        }
    } catch (e) {
        checkbox.checked = !enable;
        showToast('Network error switching mode on ' + name + '.', false);
    } finally {
        guardToggleWin[rigId] = Date.now();
        checkbox.disabled = false;
        renderGuardMenu();
    }
}
window.toggleGuardMode = toggleGuardMode;

// ===================== Home Assistant integration =====================
// Smart-plug powercycle for К/Д rigs + stokehole fan assist. Rooms, plugs,
// the fan master plug and the room-sensor watch are PULLED from Home
// Assistant (input_select.rig_N, switches named 'RIG N', switch 'Вентилятор',
// sensor 'Кочегарка … Temperature') — the panel never marks them by hand.

let haData = null;

function haApiPost(path, body) {
    return fetch(apiPath(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(body || {})
    });
}

async function fetchHa() {
    try {
        const res = await apiFetch('/api/ha');
        if (!res.ok) return null;
        const data = await res.json();
        return (data && data.success) ? data.ha : null;
    } catch (e) {
        return null;
    }
}

async function refreshHaMenu() {
    haData = await fetchHa();
    renderHaMenu();
}

function haLocChipHtml(loc) {
    if (loc === 'stokehole') return '<span class="badge bg-warning bg-opacity-25 border border-warning text-warning" title="К — stokehole">К</span>';
    if (loc === 'house') return '<span class="badge bg-info bg-opacity-25 border border-info text-info" title="Д — house">Д</span>';
    if (loc === 'none') return '<span class="badge bg-secondary bg-opacity-25 border border-secondary text-secondary-emphasis" title="— — lived-in house, never touched">—</span>';
    return '<span class="badge bg-secondary bg-opacity-25 border border-secondary text-secondary-emphasis" title="Room unknown">?</span>';
}

function haPowerStatusText(rig, rec) {
    if (rig.location === 'none' || !rig.ha_plug) return '';
    if (!rec) return 'worker: no data yet';
    const parts = [];
    if (rec.down_since) {
        const downMin = Math.floor((Date.now() / 1000 - Number(rec.down_since)) / 60);
        parts.push('unreachable ' + downMin + ' min');
        if (downMin >= 5) parts.push('<span class="text-warning fw-semibold">cycle pending</span>');
    }
    if (rec.last_result) parts.push(escapeHtml(rec.last_result));
    const lc = rec.last_cycle ? Math.floor((Date.now() / 1000 - Number(rec.last_cycle)) / 60) : null;
    if (lc !== null && lc < 180) parts.push('cycled ' + lc + ' min ago');
    return parts.join(' · ');
}

function renderHaMenu() {
    const icon = document.getElementById('haIcon');
    const list = document.getElementById('haRigList');
    if (!haData) {
        icon.className = 'bi bi-house-gear text-muted';
        return;
    }
    icon.className = 'bi bi-house-gear' +
        (!haData.configured ? ' text-muted' : (haData.connected ? ' text-success' : ' text-warning'));

    // Rows identical to the Config Source menu: name | badges | вкл/выкл switch
    const rigs = (haData.rigs || []).slice().sort(naturalRigCompare);
    if (!rigs.length) {
        list.innerHTML = '<div class="text-muted small px-3 py-2">No rigs in the cluster yet.</div>';
        renderHaRigsTable();
        return;
    }
    if (!haData.configured) {
        list.innerHTML = '<div class="text-muted small px-3 py-2">Not configured — open <i class="bi bi-gear"></i> settings.</div>';
        renderHaRigsTable();
        return;
    }
    list.innerHTML = rigs.map(rig => {
        const on = rig.ha_enabled !== false;
        const swDis = false;   // переключатель авто-powercycle доступен для ВСЕХ ригов, включая THIS RIG
        const badgeBase = rig.is_self
            ? '<span class="badge bg-success-glow border border-success text-success small">THIS RIG</span>'
            : (rig.online
                ? '<span class="badge bg-success-glow border border-success text-success small"><span class="pulse-indicator"></span>ONLINE</span>'
                : '<span class="badge bg-danger-glow border border-danger text-danger small">OFFLINE</span>');
        const badge = badgeBase + (rig.location ? ' ' + haLocChipHtml(rig.location) : '');
        return '<div class="guard-rig-row" data-rig="' + escapeHtml(rig.id) + '">' +
            '<div class="guard-rig-name">' + escapeHtml(rig.name || rig.id) + '</div>' +
            '<div class="guard-rig-badges">' + badge + '</div>' +
            '<div class="guard-switch-wrap">' +
                '<i class="bi bi-slash-circle guard-side-icon text-muted" title="Auto powercycle OFF"></i>' +
                '<div class="form-check form-switch mb-0">' +
                    '<input class="form-check-input" type="checkbox" role="switch" ' + (on ? 'checked' : '') +
                    ' title="' + (swDis ? 'This rig powercycles itself via its own watchdogs' : 'Switch auto powercycle ON / OFF for this rig') + '"' +
                    ' onchange="haRigToggle(\'' + rig.id + '\', this)"' + (swDis ? ' disabled' : '') + '>' +
                '</div>' +
                '<i class="bi bi-lightning-charge guard-side-icon' + (on ? ' text-success' : ' text-muted') + '" title="Auto powercycle ON"></i>' +
            '</div>' +
        '</div>';
    }).join('');
    alignHaColumns();
    renderHaRigsTable();
}

// Auto line in the settings modal: fan master plug + room-sensor watch, both
// pulled from Home Assistant by the backend (no manual entity picking).
function refreshHaAutoLine() {
    const fw = (haData && haData.fan_worker) || {};
    const plugEl = document.getElementById('haAutoFanPlug');
    const roomEl = document.getElementById('haAutoRoom');
    const q = fw.quorum || {};
    if (plugEl) {
        let txt = fw.master_plug ? fw.master_plug + ' (Вентилятор)' : 'not found in HA';
        // The fan blows only with the master AND a speed channel: show the live speed
        if (fw.master_plug && fw.step !== undefined && fw.step !== null) {
            txt += ' · speed ' + (fw.step || 0);
        }
        if (fw.vote && fw.vote.key) {
            txt += ' · vote ' + fw.vote.key.replace('on:', 'speed ');
        }
        if (q.winner) {
            txt += ' · quorum ' + q.winner.replace('on:', 'speed ')
                + ' (' + ((q.counts || {})[q.winner] || 0) + '/' + (q.voters || 0) + ')';
        }
        plugEl.textContent = txt;
        plugEl.className = fw.last_action === 'on' ? 'text-success' : 'text-info';
    }
    if (roomEl) {
        if (fw.room_temp !== null && fw.room_temp !== undefined) {
            roomEl.textContent = fw.room_sensor + ' · ' + fw.room_temp + '°C — HA automations manage the fan';
            roomEl.className = 'text-success';
        } else {
            roomEl.textContent = (fw.room_sensor || 'sensor not found') +
                ' · dark — panel holds the cards cool (speed ladder 1-4, cluster quorum)';
            roomEl.className = 'text-warning';
        }
    }
}

// Read-only rig rows in the settings modal: rooms and plugs are pulled from
// Home Assistant, so the panel only shows them and offers manual powercycle.
function renderHaRigsTable() {
    const host = document.getElementById('haRigSettings');
    if (!host) return;
    refreshHaAutoLine();
    const rigs = (haData && haData.rigs ? haData.rigs : []).slice().sort(naturalRigCompare);
    if (!rigs.length) {
        host.innerHTML = '<div class="small text-muted py-2">No rigs in the cluster yet.</div>';
        return;
    }
    host.innerHTML = rigs.map(r => {
        const canCycle = !r.is_self && r.location && r.location !== 'none' && r.ha_plug;
        const plugTxt = r.ha_plug
            ? '<span class="ha-plug-text text-info" title="Smart plug entity pulled from HA (switch named \'RIG N\')">' + escapeHtml(r.ha_plug) + '</span>'
            : '<span class="ha-plug-text text-muted" title="No plug found in HA for this rig">no plug</span>';
        return '<div class="ha-rig-row d-flex align-items-center gap-2" data-rig="' + escapeHtml(r.id) + '">' +
            '<div class="ha-settings-name text-truncate" title="' + escapeHtml(r.name || r.id) + '">' +
                escapeHtml(r.name || r.id) + (r.is_self ? ' <span class="badge bg-primary bg-opacity-25 text-primary border border-primary fs-10px">THIS RIG</span>' : '') +
            '</div>' +
            '<span class="ha-loc-chip">' + haLocChipHtml(r.location || '') + '</span>' +
            plugTxt +
            (canCycle ? '<button class="btn btn-sm btn-outline-danger py-0 px-2 ha-cycle-btn ms-auto" title="Manual plug powercycle (OFF 30 s -> ON)" onclick="haPowercycleManual(\'' + r.id + '\')"><i class="bi bi-power"></i></button>' : '') +
        '</div>';
    }).join('');
}

// Column geometry identical to the Config Source menu: fix every name cell to
// the widest name so badges line up in a column, then size the badge column.
// Needs real geometry — skipped while the dropdown is hidden (shown.bs.* runs).
function alignHaColumns() {
    const menu = document.getElementById('haMenu');
    if (menu && !menu.classList.contains('show')) return;
    const list = document.getElementById('haRigList');
    if (!list) return;
    const names = list.querySelectorAll('.guard-rig-name');
    if (!names.length) return;
    let maxNameW = 0;
    names.forEach(n => { maxNameW = Math.max(maxNameW, n.offsetWidth); });
    if (!maxNameW) return;
    names.forEach(n => { n.style.minWidth = maxNameW + 'px'; });
    const badgeCols = list.querySelectorAll('.guard-rig-badges');
    let maxBadgeW = 0;
    badgeCols.forEach(b => { maxBadgeW = Math.max(maxBadgeW, b.scrollWidth); });
    badgeCols.forEach(b => { b.style.width = maxBadgeW + 'px'; });
}

// Per-rig auto powercycle switch (вкл/выкл). Rooms and plugs live in Home
// Assistant - this only gates the panel's own auto-powercycle worker.
async function haRigToggle(rigId, el) {
    const rig = (haData && haData.rigs || []).find(r => r.id === rigId);
    try {
        const res = await haApiPost('api/ha/enabled', {
            rig_id: rigId,
            enabled: el.checked
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            if (rig) rig.ha_enabled = el.checked;
            showToast(el.checked ? 'Auto powercycle ON' : 'Auto powercycle OFF', true);
            renderHaMenu();
        } else {
            el.checked = !el.checked;
            showToast(data.message || 'Failed to save', false);
        }
    } catch (e) {
        el.checked = !el.checked;
        showToast('Network error saving rig settings.', false);
    }
}

async function openHaConnectModal() {
    const modalEl = document.getElementById('haConnectModal');
    if (!haData) haData = await fetchHa();
    document.getElementById('haUrlInput').value = (haData && haData.url) || '';
    document.getElementById('haTokenInput').value = '';   // empty = keep saved
    document.getElementById('haEnabledSwitch').checked = haData ? haData.enabled : true;
    renderHaRigsTable();
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
    // Fresh pull every time the window opens: rooms/plugs/fan entities may
    // have changed in Home Assistant since the last worker tick.
    try {
        const res = await haApiPost('api/ha/refresh', {});
        const data = await res.json().catch(() => ({}));
        if (data && data.success && data.ha) {
            haData = data.ha;
            renderHaMenu();
        }
    } catch (e) { /* keep the last view */ }
}

async function saveHaConfig() {
    const btn = document.getElementById('haSaveConfigBtn');
    btn.disabled = true;
    try {
        const body = {
            url: document.getElementById('haUrlInput').value.trim(),
            enabled: document.getElementById('haEnabledSwitch').checked
        };
        const token = document.getElementById('haTokenInput').value.trim();
        if (token) body.token = token;
        const res = await haApiPost('api/ha/config', body);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            bootstrap.Modal.getOrCreateInstance(document.getElementById('haConnectModal')).hide();
            showToast('Home Assistant: ' + (data.message || 'saved'), true, (data.ha && !data.ha.connected));
            await refreshHaMenu();
        } else {
            showToast(data.message || 'Failed to save HA connection.', false);
        }
    } catch (e) {
        showToast('Network error saving HA connection.', false);
    } finally {
        btn.disabled = false;
    }
}

async function testHaConnection() {
    const btn = document.getElementById('haTestBtn');
    const resultEl = document.getElementById('haTestResult');
    btn.disabled = true;
    resultEl.classList.remove('d-none', 'text-success', 'text-danger');
    resultEl.innerHTML = '<i class="bi bi-hourglass-split me-1"></i>Testing…';
    try {
        const body = { url: document.getElementById('haUrlInput').value.trim() };
        const token = document.getElementById('haTokenInput').value.trim();
        if (token) body.token = token;
        const res = await haApiPost('api/ha/test', body);
        const data = await res.json().catch(() => ({}));
        if (data.success) {
            resultEl.classList.add('text-success');
            resultEl.innerHTML = '<i class="bi bi-check-circle-fill me-1"></i>' + escapeHtml(data.message || 'Connected');
        } else {
            resultEl.classList.add('text-danger');
            resultEl.innerHTML = '<i class="bi bi-x-circle-fill me-1"></i>' + escapeHtml(data.message || 'Failed');
        }
    } catch (e) {
        resultEl.classList.add('text-danger');
        resultEl.innerHTML = '<i class="bi bi-x-circle-fill me-1"></i>network error';
    } finally {
        btn.disabled = false;
    }
}

async function shareHaConfig() {
    if (!haData || !haData.configured) { showToast('Connect to Home Assistant first.', false); return; }
    if (!confirm('Push the HA connection (URL + token) to all cluster rigs?')) return;
    const btn = document.getElementById('haShareBtn');
    btn.disabled = true;
    try {
        const res = await haApiPost('api/ha/share', {});
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            const okN = (data.share || []).filter(r => r.ok).length;
            const fails = (data.share || []).filter(r => !r.ok).map(r => r.rig + ': ' + (r.message || 'failed'));
            showToast('HA connection shared: ' + okN + '/' + (data.share || []).length + ' rigs' + (fails.length ? ' · ' + fails.slice(0, 2).join(' | ') : ''), okN > 0, okN === 0);
        } else {
            showToast(data.message || 'Share failed.', false);
        }
    } catch (e) {
        showToast('Network error during share.', false);
    } finally {
        btn.disabled = false;
    }
}

async function haFanManual(action) {
    const stepEl = document.getElementById('haFanStep');
    const step = stepEl ? parseInt(stepEl.value || '1', 10) || 1 : 1;
    try {
        const res = await haApiPost('api/ha/fan', { action, step });
        const data = await res.json().catch(() => ({}));
        showToast(data.message || (data.success ? 'Done' : 'Failed'), data.success, data.success === false && res.status === 409);
        await refreshHaMenu();
    } catch (e) {
        showToast('Network error.', false);
    }
}

async function haPowercycleManual(rigId) {
    const rig = (haData && haData.rigs || []).find(r => r.id === rigId);
    const name = rig ? (rig.name || rigId) : rigId;
    if (!confirm('Power cycle ' + name + ' via its smart plug? The rig will be OFF for ~' + '30 s (plug OFF 30 s -> ON).')) return;
    try {
        const res = await haApiPost('api/ha/powercycle', { rig_id: rigId });
        const data = await res.json().catch(() => ({}));
        showToast(data.message || (data.success ? 'Power cycle done' : 'Failed'), data.success, data.success === false && res.status === 409);
        await refreshHaMenu();
    } catch (e) {
        showToast('Network error.', false);
    }
}
window.haFanManual = haFanManual;
window.haPowercycleManual = haPowercycleManual;
window.shareHaConfig = shareHaConfig;


// Toast notification helper
let _toastTimer = null;
function showToast(message, isSuccess = true, isWarn = false) {
    const toastEl = document.getElementById('statusToast');
    const toastMessage = document.getElementById('toastMessage');
    const toastIcon = document.getElementById('toastIcon');

    toastMessage.textContent = message;

    if (isWarn) {
        toastEl.className = 'toast align-items-center text-bg-warning border-0 show';
        toastIcon.className = 'bi bi-exclamation-triangle-fill fs-5';
    } else if (isSuccess) {
        toastEl.className = 'toast align-items-center text-bg-success border-0 show';
        toastIcon.className = 'bi bi-check-circle-fill fs-5';
    } else {
        toastEl.className = 'toast align-items-center text-bg-danger border-0 show';
        toastIcon.className = 'bi bi-exclamation-octagon-fill fs-5';
    }

    if (_toastTimer) clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => {
        toastEl.classList.remove('show');
        _toastTimer = null;
    }, 4500);
}

// Show the auth overlay in a clean state (never carry a typed password into it)
function showLoginOverlay() {
    const overlay = document.getElementById('loginOverlay');
    if (!overlay) return;
    // Already on the auth screen? Leave it untouched — background polls keep
    // hitting 401 and re-calling this; wiping now would clear the field the
    // user is mid-typing into
    if (!overlay.classList.contains('d-none')) return;
    overlay.classList.remove('d-none');
    // inline display (rendered 'none' for authenticated sessions) must be
    // overridden explicitly — classes alone lose to the inline style
    overlay.style.display = 'flex';
    const pwd = document.getElementById('loginPassword');
    if (pwd) pwd.value = '';
    const err = document.getElementById('loginError');
    if (err) err.classList.add('d-none');
}

// Fetch stats from backend API
let statsRunId = 0; // stale-guard: only the latest fetch may paint the dashboard
async function fetchStats() {
    const runId = ++statsRunId;
    try {
        const response = await apiFetch('/api/stats');

        // Handle 401 Unauthorized status
        if (response.status === 401) {
            showLoginOverlay();
            return;
        }

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errText}`);
        }

        const data = await response.json();

        // A newer fetch (interval tick / rig switch) superseded this one —
        // never let a stale response overwrite fresh dashboard state
        if (runId !== statsRunId) return;
        
        // Hide login if active (restored session on page reload)
        if (!document.getElementById('loginOverlay').classList.contains('d-none')) {
            document.getElementById('loginOverlay').classList.add('d-none');
            loadTuningSettings();
            loadClusterData();
            loadAccessList();
        }
        
        // Keep CSRF token fresh (survives page reloads while session is alive)
        if (data.csrf_token) {
            csrfToken = data.csrf_token;
        }
        
        // Save OC data globally to prefill forms
        activeOverclocks = data.overclocks;
        
        // Update header & badges
        document.getElementById('rigScopeName').textContent = getRigName(currentRigId);
        document.getElementById('dashboardRigNameText').textContent = getRigName(currentRigId);
        document.getElementById('dashboardVersion').textContent = data.system.dashboard_version;
        
        // Update System Diagnostics Panel
        document.getElementById('statRigId').textContent = data.system.rig_id;
        document.getElementById('statUptime').textContent = data.system.uptime;
        document.getElementById('statCpu').textContent = data.system.cpu_load[0].toFixed(2);
        document.getElementById('statRam').textContent = data.system.ram_used_pct + '% / ' + data.system.ram_total_gb + ' GB';
        document.getElementById('statMiner').textContent = data.system.active_miner;
        document.getElementById('statVersion').textContent = data.system.hive_version;

        // Row 3: shares / extra fans / miner uptime / GPU mini-cards
        const sharesEl = document.getElementById('statShares');
        if (sharesEl) {
            const sh = data.shares;
            if (!sh) {
                sharesEl.textContent = '—';
                sharesEl.className = 'stat-value text-secondary-gradient';
                sharesEl.removeAttribute('style');
                sharesEl.title = 'Share counters unavailable (miner stats API did not report them)';
            } else {
                const acc = sh.accepted || 0, rej = sh.rejected || 0;
                const tot = acc + rej;
                const rejPct = tot > 0 ? (100 * rej / tot) : 0;
                const accPct = 100 - rejPct;
                const pctCls = rejPct > 3 ? 'text-danger-gradient' : (rejPct > 1 ? 'text-amber-gradient' : 'text-success-gradient');
                sharesEl.innerHTML =
                    '<span class="text-success-gradient">' + acc.toLocaleString() + '</span>' +
                    ' <span class="text-secondary-gradient">/</span> ' +
                    '<span class="' + (rej > 0 ? 'text-danger-gradient' : 'text-secondary-gradient') + '">' + rej.toLocaleString() + '</span>' +
                    '<span class="' + pctCls + '" style="font-size:0.72em;margin-left:1em">(' + accPct.toFixed(1) + '%)</span>';
                sharesEl.className = 'stat-value';
                sharesEl.removeAttribute('style');
                sharesEl.title = 'Accepted ' + accPct.toFixed(1) + '% · Rejected ' + rejPct.toFixed(1) + '%' +
                    (rejPct > 3 ? ' — high reject rate!' : '');
            }
        }
        const xfEl = document.getElementById('statExtraFans');
        if (xfEl) {
            const xf = data.extra_fans;
            if (!xf) {
                xfEl.textContent = '—';
                xfEl.className = 'stat-value text-secondary-gradient';
                xfEl.removeAttribute('style');
                xfEl.title = 'No controllable (PWM) extra fans detected';
            } else {
                // Same dynamic fan hue scale as Avg Fan (yellow -> orange -> red),
                // per customer review v1.12.50 (the fixed algo teal was reverted)
                setFanStatValue(xfEl, xf.avg_duty + ' %', xf.avg_duty);
                xfEl.title = 'Average speed of ' + xf.count + ' extra fan(s)' +
                    (xf.source === 'mknet' ? ' (' + (xf.label || 'USB fan controller') + ')' : '');
            }
        }
        const minerUpEl = document.getElementById('statMinerUptime');
        if (minerUpEl) {
            const upS = data.miner_uptime_s;
            minerUpEl.textContent = (upS == null) ? 'Stopped' : fmtDurationShort(upS);
            minerUpEl.className = 'stat-value ' + (upS == null ? 'text-danger-gradient' : 'text-success-gradient');
            minerUpEl.title = (upS == null) ? 'Miner screen session is not running' : 'Time since the miner started';
        }
        renderGpuMiniCards(data.gpus);

        // Calculate and Update GPU Overall Summaries
        let totalPower = 0;
        let sumTemp = 0;
        let sumFan = 0;
        let gpuCount = data.gpus.length;

        data.gpus.forEach(gpu => {
            totalPower += parseFloat(gpu.power) || 0;
            sumTemp += parseFloat(gpu.temp) || 0;
            sumFan += parseFloat(gpu.fan) || 0;
        });

        let avgTemp = gpuCount > 0 ? (sumTemp / gpuCount).toFixed(1) : 0;
        let avgFan = gpuCount > 0 ? (sumFan / gpuCount).toFixed(1) : 0;

        const avgTempEl = document.getElementById('statAvgTemp');
        avgTempEl.textContent = avgTemp + ' °C';
        avgTempEl.className = 'stat-value ' + (gpuCount > 0 ? tempGradientClass(avgTemp) : 'text-secondary-gradient');
        const avgFanEl = document.getElementById('statAvgFan');
        setFanStatValue(avgFanEl, avgFan + ' %', gpuCount > 0 ? avgFan : 0);
        document.getElementById('statTotalPower').textContent = totalPower.toFixed(1) + ' W';
        const coinAlgo = (data.system.coin || 'Unknown') + (data.miner_algo ? ' (' + data.miner_algo + ')' : '');
        document.getElementById('statCoin').textContent = coinAlgo;
        
        // Total GPUs / Total Speed reflect the active hardware tab
        updateHardwareStatBoxes(data);
        
        // Update CPU Mining Panel
        document.getElementById('cpuModelName').textContent = data.system.cpu.model;
        const cpuTempEl = document.getElementById('cpuTemp');
        cpuTempEl.textContent = data.system.cpu.temp + ' °C';
        cpuTempEl.className = 'stat-value ' + tempGradientClass(data.system.cpu.temp);

        const hpStatus = document.getElementById('hugePagesStatus');
        if (data.system.cpu.hugepages) {
            hpStatus.textContent = "Enabled";
            hpStatus.className = "stat-value text-success-gradient";
        } else {
            hpStatus.textContent = "Disabled";
            hpStatus.className = "stat-value text-danger-gradient";
        }
        
        const hashrate = parseFloat((data.system.cpu || {}).hashrate) || 0;
        const formattedHash = hashrate > 1000 ? (hashrate / 1000).toFixed(2) + ' kH/s' : hashrate.toFixed(0) + ' H/s';
        document.getElementById('cpuHashrateBadge').textContent = formattedHash;
        lastHugepagesEnabled = !!data.system.cpu.hugepages;

        // Render GPU cards + integrated graphics tab
        renderGpus(data.gpus);
        renderIgpus(data.igpus || [], data.system);
        prefillAllOc();
        lastStatsData = data;
        if (activeView === 'dashboard' && activeDashTab === 'fans') renderAfLiveChips();

    } catch (error) {
        console.error("Error fetching stats:", error);
        document.getElementById('gpuListRows').innerHTML = `
            <div class="text-center py-4">
                <div class="alert alert-danger border-0 mb-0" role="alert">
                    <i class="bi bi-wifi-off fs-1 d-block mb-2"></i>
                    <h4 class="alert-heading fw-bold">Failed to Load GPU Stats</h4>
                    <p class="mb-0 small">${escapeHtml(error.message)}</p>
                </div>
            </div>
        `;
        
        // Also update stat boxes to show error
        document.querySelectorAll('.stat-value').forEach(el => {
            if (el.textContent === 'Loading...') {
                el.textContent = 'Error';
                el.className = 'stat-value text-danger';
            }
        });
    }
}

// Render GPU layout dynamically (two-line stacked rows: identity grows, metrics pair up vertically)
// Rows go under the static card header (Share / Set settings / Refresh live there)
function renderGpus(gpus) {
    const container = document.getElementById('gpuListRows');
    container.innerHTML = '';

    if (gpus.length === 0) {
        container.innerHTML = `
            <div class="text-center py-4">
                <p class="text-muted">No mining GPUs detected on this rig.</p>
            </div>
        `;
        return;
    }
    
    const oc = activeOverclocks || {};
    const nvOc = oc.nvidia || {};
    const amdOc = oc.amd || {};
    // Hive nvidia-oc semantics: short per-GPU lists are padded with the last
    // token up to GPU count (scalar = every GPU) — mirror that for display
    const at = (arr, i) => {
        if (!arr || arr.length === 0) return undefined;
        return arr[i] !== undefined ? arr[i] : arr[arr.length - 1];
    };
    const pick = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '' && v !== '0') || '';
    const ico = n => `<i class="bi ${n}"></i>`;
    const dash = '<span class="gpu-mini-empty">–</span>';
    const sep = '<span class="gpu-mini-sub"> · </span>';
    
    // One bar line (Temp / Fan) inside the stacked bar column
    const tfLine = (iconName, label, pct, barGlow, valHtml, valCls) => `
        <div class="gpu-tf-line">
            <span class="gpu-metric-name">${ico(iconName)}${label}</span>
            <div class="progress flex-grow-1 bg-black bg-opacity-20" style="height: 6px;">
                <div class="progress-bar progress-bar-glow-${barGlow}" role="progressbar"
                     style="width: ${pct}%" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"></div>
            </div>
            <span class="gpu-metric-val ${valCls}">${valHtml}</span>
        </div>`;
    
    // One label + right-aligned value line of a stacked column
    const stackLine = (labelHtml, valHtml, valCls) => `
        <div class="gpu-stack-line">
            <span class="gpu-mini-label">${labelHtml}</span>
            <span class="gpu-stack-val ${valCls}">${valHtml}</span>
        </div>`;
    
    const rows = gpus.map(gpu => {
        const tempGlow = gpu.temp > 75 ? 'red' : (gpu.temp > 65 ? 'primary' : 'green');
        const fanGlow = gpu.fan > 80 ? 'red' : 'primary';
        const i = gpu.index;
        const isNv = (gpu.brand || '').toLowerCase() === 'nvidia';
        
        // Applied OC per GPU (nvidia: CLOCK/LCLOCK/MEM+LMEM/PLIMIT; amd: CORE/MEM/PL)
        const src = isNv ? nvOc : amdOc;
        const offV = pick(at(src.core, i));
        const lockV = isNv ? pick(at(nvOc.lcore, i)) : '';
        const memOffV = pick(at(src.mem, i));
        const memLockV = isNv && !memOffV ? pick(at(nvOc.lmem, i)) : '';
        const plV = pick(at(src.pl, i));
        const ocVal = (v, plus) => {
            if (!v) return dash;
            const n = parseInt(v, 10);
            return (plus && n > 0 ? '+' + n : v);
        };
        
        // Identity meta: real vendor, bus, VRAM, VBIOS (values come from the rig's
        // nvidia-smi output — escape before they touch innerHTML)
        const vendor = gpu.subvendor || gpu.brand || '';
        const vendorCls = /^[a-z0-9_-]+$/i.test(vendor) ? vendor.toLowerCase() : 'unknown';
        const metaText = [vendor, gpu.bus_id,
                          gpu.vram_mb ? gpu.vram_mb + ' MB' : '', gpu.vbios].filter(Boolean).join(' • ');
        const metaHtml = `<span class="brand-${vendorCls}">${escapeHtml(vendor)}</span>` +
            escapeHtml(metaText.slice(vendor.length));
        
        // Power: draw / enforced limit / (min–max range). Laptop cards report
        // power.limit as [N/A]: show the enforced default and mark the lock
        const pwrDraw = Math.round(gpu.power);
        const plShown = gpu.power_limit > 0 ? gpu.power_limit : (gpu.power_default || 0);
        const plLocked = gpu.power_limit > 0 ? '' : (gpu.pl_supported === false ? ' 🔒' : '');
        const pwrLimit = plShown > 0 ? '/' + Math.round(plShown) + 'W' + plLocked : 'W';
        const pwrRange = (gpu.power_min > 0 && gpu.power_max > 0)
            ? `<span class="gpu-mini-sub"> · ${Math.round(gpu.power_min)}–${Math.round(gpu.power_max)}</span>` : '';
        
        // Core bottom line: offset + locked core side by side
        const coreBot = [
            offV ? `<span class="gv-off">${ocVal(offV, true)}</span>` : '',
            lockV ? `<span class="gv-lock">${ico('bi-lock-fill')}${ocVal(lockV)}</span>` : ''
        ].filter(Boolean).join(sep) || dash;
        // Mem bottom line: offset, or locked mem when MEM lives in LMEM
        const memBot = memOffV ? `<span class="gv-mem">${ocVal(memOffV, true)}</span>`
            : (memLockV ? `<span class="gv-lock">${ico('bi-lock-fill')}${ocVal(memLockV)}</span>` : dash);
        // PL bottom line: enforced limit + min–max range
        const plBot = `${plV ? `<span class="gv-pl">${plV}</span>` : dash}${plV ? pwrRange : ''}`;
        
        return `
            <div class="gpu-list-row">
                <!-- GPU identity (grows: full model name + vendor/bus/VRAM/VBIOS) -->
                <div class="gpu-list-id">
                    <span class="badge bg-primary bg-opacity-25 text-primary fw-bold font-monospace">GPU ${i}</span>
                    <div class="gpu-list-name">
                        <div class="gpu-list-model" title="${escapeHtml(gpu.model)}">${escapeHtml(gpu.model)}</div>
                        <div class="gpu-list-sub" title="${escapeHtml(metaText)}">${metaHtml}</div>
                    </div>
                </div>

                <!-- Hashrate -->
                <span class="badge bg-accent-glow text-primary fw-bold font-monospace gpu-list-hash">${fmtSpeed(gpu.hashrate)}</span>

                <!-- Temp / Fan stacked bars (each bar gets the full column width) -->
                <div class="gpu-tf-col">
                    ${tfLine('bi-thermometer-half', 'Temp', gpu.temp, tempGlow, gpu.temp + '°C',
                             'gv-' + (tempGlow === 'red' ? 'red' : (tempGlow === 'primary' ? 'amber' : 'green')))}
                    ${tfLine('bi-fan', 'Fan', gpu.fan, fanGlow, gpu.fan + '%',
                             'gv-' + (fanGlow === 'red' ? 'red' : 'cyan'))}
                </div>

                <!-- Current clocks stacked over applied OC (fixed-width columns, values right-aligned) -->
                <div class="gpu-stack-col gpu-col-core">
                    ${stackLine(`${ico('bi-speedometer2')}Core`, `${gpu.core_clock}<span class="gpu-mini-sub"> MHz</span>`, 'gv-clk')}
                    ${stackLine(`${ico('bi-arrow-up-circle')}Off`, coreBot, '')}
                </div>
                <div class="gpu-stack-col gpu-col-mem">
                    ${stackLine(`${ico('bi-memory')}Mem`, `${gpu.mem_clock}<span class="gpu-mini-sub"> MHz</span>`, 'gv-clk')}
                    ${stackLine(`${ico('bi-arrow-up-circle')}Off`, memBot, '')}
                </div>
                <div class="gpu-stack-col gpu-col-pwr">
                    ${stackLine(`${ico('bi-lightning-charge-fill')}Pwr`, `<span class="gv-red">${pwrDraw}</span><span class="gpu-mini-sub">${pwrLimit}</span>`, '')}
                    ${stackLine(`${ico('bi-plug-fill')}PL`, plBot, '')}
                </div>

                <!-- Action -->
                <button class="btn btn-sm btn-outline-primary gpu-list-actions" 
                        title="Edit overclocks for GPU ${i}" onclick="openOcModal('${gpu.brand}', ${i})">
                    <i class="bi bi-sliders"></i>
                </button>
            </div>
        `;
    }).join('');
    
    const wrap = document.createElement('div');
    wrap.innerHTML = rows;
    container.appendChild(wrap);
}

// Render CPU integrated graphics cards + CPU mining card (separate tab)
function renderIgpus(igpus, system) {
    const container = document.getElementById('igpuContainer');
    container.innerHTML = '';
    
    // CPU mining card with settings access
    const cpu = system && system.cpu ? system.cpu : null;
    if (cpu) {
        const cpuHash = cpu.hashrate || 0;
        const cpuHashStr = cpuHash > 1000 ? (cpuHash / 1000).toFixed(2) + ' kH/s' : cpuHash.toFixed(0) + ' H/s';
        const cpuTempClass = cpu.temp > 85 ? 'red' : (cpu.temp > 70 ? 'primary' : 'green');
        
        const cpuCol = document.createElement('div');
        cpuCol.className = 'col-md-6 col-lg-4';
        cpuCol.innerHTML = `
            <div class="card glass-card h-100">
                <div class="card-body d-flex flex-column justify-content-between">
                    <div>
                        <div class="gpu-header d-flex justify-content-between align-items-center mb-3">
                            <span class="small fw-semibold text-muted">CPU</span>
                            <span class="badge bg-accent-glow text-info fw-bold font-monospace">${cpuHashStr}</span>
                        </div>
                        
                        <h3 class="h6 fw-bold mb-1" style="font-size: 0.95rem;">${escapeHtml(cpu.model)}</h3>
                        <p class="small text-muted mb-3">
                            <span class="brand-intel">XMRig CPU Mining</span> • Huge Pages: ${cpu.hugepages ? '<span class="text-success fw-semibold">Enabled</span>' : '<span class="text-danger fw-semibold">Disabled</span>'}
                        </p>
                        
                        <div class="metric-row">
                            <div class="metric-label">
                                <span>Temperature</span>
                                <span class="metric-value">${cpu.temp}°C</span>
                            </div>
                            <div class="progress bg-black bg-opacity-20" style="height: 8px;">
                                <div class="progress-bar progress-bar-glow-${cpuTempClass}" 
                                     role="progressbar" style="width: ${cpu.temp}%" aria-valuenow="${cpu.temp}" aria-valuemin="0" aria-valuemax="100"></div>
                            </div>
                        </div>
                    </div>
                    
                    <div class="mt-4">
                        <button class="btn btn-sm btn-outline-info w-100 py-2 fw-semibold d-flex align-items-center justify-content-center gap-1" 
                                onclick="openCpuSettings()">
                            <i class="bi bi-gear"></i> Edit CPU Settings
                        </button>
                    </div>
                </div>
            </div>
        `;
        container.appendChild(cpuCol);
    }
    
    if (!igpus || igpus.length === 0) {
        if (!cpu) {
            container.innerHTML = `
                <div class="col-12 text-center py-4">
                    <p class="text-muted">No integrated graphics detected on this system.</p>
                </div>
            `;
        }
        return;
    }
    
    igpus.forEach(igpu => {
        const tempClass = igpu.temp > 85 ? 'danger' : (igpu.temp > 70 ? 'warning' : 'success');
        
        const cardCol = document.createElement('div');
        cardCol.className = 'col-md-6 col-lg-4';
        
        cardCol.innerHTML = `
            <div class="card glass-card h-100">
                <div class="card-body">
                    <div class="gpu-header d-flex justify-content-between align-items-center mb-3">
                        <span class="small fw-semibold text-muted">iGPU ${igpu.index}</span>
                        <span class="badge bg-accent-glow text-info fw-bold">Integrated</span>
                    </div>
                    
                    <h3 class="h5 fw-bold mb-1">${escapeHtml(igpu.model)}</h3>
                    <p class="small text-muted mb-3">
                        <span class="brand-${/^[a-z0-9_-]+$/i.test(igpu.brand || '') ? igpu.brand.toLowerCase() : 'unknown'}">${escapeHtml(igpu.brand)}</span> • Built into processor, not used for mining
                    </p>
                    
                    <div class="metric-row">
                        <div class="metric-label">
                            <span>Temperature</span>
                            <span class="metric-value">${igpu.temp}°C</span>
                        </div>
                        <div class="progress bg-black bg-opacity-20" style="height: 8px;">
                            <div class="progress-bar progress-bar-glow-${tempClass === 'danger' ? 'red' : (tempClass === 'success' ? 'green' : 'primary')}" 
                                 role="progressbar" style="width: ${igpu.temp}%" aria-valuenow="${igpu.temp}" aria-valuemin="0" aria-valuemax="100"></div>
                        </div>
                    </div>

                    <div class="row g-2 mt-2 pt-2 border-top border-secondary-subtle text-center">
                        <div class="col-6">
                            <div class="small text-muted">Fan</div>
                            <div class="fw-semibold small">${igpu.fan}%</div>
                        </div>
                        <div class="col-6">
                            <div class="small text-muted">Power</div>
                            <div class="fw-semibold small text-danger-emphasis">${igpu.power}W</div>
                        </div>
                    </div>
                </div>
            </div>
        `;
        
        container.appendChild(cardCol);
    });
}

// Open CPU mining settings modal
window.openCpuSettings = function() {
    document.getElementById('cpuHugepagesSelect').value = lastHugepagesEnabled ? 'enable' : 'disable';
    const modal = new bootstrap.Modal(document.getElementById('cpuSettingsModal'));
    modal.show();
};

// Prefill and open the correct modal for the selected GPU
window.openOcModal = function(brand, index) {    const placeholders = document.querySelectorAll('.gpu-index-placeholder');
    placeholders.forEach(el => el.textContent = index);
    
    const inputs = document.querySelectorAll('.gpu-index-input');
    inputs.forEach(el => el.value = index);

    if (brand === "NVIDIA") {
        const nvCore = activeOverclocks.nvidia?.core?.[index] || "";
        const nvLcore = activeOverclocks.nvidia?.lcore?.[index] || "";
        const nvMem = activeOverclocks.nvidia?.mem?.[index] || "";
        const nvLmem = activeOverclocks.nvidia?.lmem?.[index] || "";
        const nvPl = activeOverclocks.nvidia?.pl?.[index] || "";
        const nvFan = activeOverclocks.nvidia?.fan?.[index] || "";
        const nvDelay = activeOverclocks.nvidia?.delay || "";

        document.getElementById('nvCore').value = nvCore === "0" ? "" : nvCore;
        document.getElementById('nvLcore').value = nvLcore === "0" ? "" : nvLcore;
        document.getElementById('nvMem').value = nvMem === "0" ? "" : nvMem;
        document.getElementById('nvLmem').value = nvLmem === "0" ? "" : nvLmem;
        document.getElementById('nvPl').value = nvPl === "0" ? "" : nvPl;
        document.getElementById('nvFan').value = nvFan === "0" ? "" : nvFan;
        document.getElementById('nvDelay').value = nvDelay === "0" ? "" : nvDelay;
        document.getElementById('nvLed').checked = activeOverclocks.nvidia?.led === "1";
        document.getElementById('nvPill').checked = activeOverclocks.nvidia?.pill === "1";
        document.getElementById('nvP0').checked = activeOverclocks.nvidia?.p0 === "1";
        document.getElementById('nvIdle').checked = activeOverclocks.nvidia?.idle === "1";

        const modal = new bootstrap.Modal(document.getElementById('nvOcModal'));
        modal.show();
    } else if (brand === "AMD") {
        const oc = activeOverclocks.amd || {};
        document.getElementById('amdCore').value = (oc.core?.[index] === "0" ? "" : oc.core?.[index]) || "";
        document.getElementById('amdMem').value = (oc.mem?.[index] === "0" ? "" : oc.mem?.[index]) || "";
        document.getElementById('amdVdd').value = (oc.vdd?.[index] === "0" ? "" : oc.vdd?.[index]) || "";
        document.getElementById('amdVddci').value = (oc.vddci?.[index] === "0" ? "" : oc.vddci?.[index]) || "";
        document.getElementById('amdMvdd').value = (oc.mvdd?.[index] === "0" ? "" : oc.mvdd?.[index]) || "";
        document.getElementById('amdDpm').value = (oc.dpm?.[index] === "0" ? "" : oc.dpm?.[index]) || "";
        document.getElementById('amdRef').value = (oc.ref?.[index] === "0" ? "" : oc.ref?.[index]) || "";
        document.getElementById('amdPl').value = (oc.pl?.[index] === "0" ? "" : oc.pl?.[index]) || "";
        document.getElementById('amdFan').value = (oc.fan?.[index] === "0" ? "" : oc.fan?.[index]) || "";

        const modal = new bootstrap.Modal(document.getElementById('amdOcModal'));
        modal.show();
    }
};

// Submit overclock data via AJAX
async function submitOverclock(formElement, modalId) {
    const formData = new FormData(formElement);
    const payload = {};
    
    formData.forEach((value, key) => {
        if (key === 'index') {
            payload[key] = parseInt(value);
        } else if (key === 'brand') {
            payload[key] = value;
        } else if (key === 'delay' && value.trim() === '') {
            // Blank delay in the per-GPU modal = unchanged: delay is the
            // rig-wide RUNNING_DELAY, and posting '0' for it would wipe the
            // value set for the whole rig by the all-GPU form (mirrors the
            // all-GPU payload, which only sends non-empty delay). Type 0 to
            // clear it explicitly.
        } else {
            payload[key] = value.trim() === '' ? '0' : value.trim();
        }
    });

    // Unchecked checkboxes are not serialized by FormData — send explicit 0/1
    formElement.querySelectorAll('input[type="checkbox"][name]').forEach(cb => {
        payload[cb.name] = cb.checked ? '1' : '0';
    });

    const submitBtn = formElement.querySelector('button[type="submit"]');
    const originalText = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Saving...`;

    try {
        const response = await apiFetch('/api/overclock', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-Token': csrfToken
            },
            body: JSON.stringify(payload)
        });

        const data = await response.json();
        
        if (response.ok && data.success) {
            showToast(data.message, true);
            const modalInstance = bootstrap.Modal.getInstance(document.getElementById(modalId));
            modalInstance.hide();
            fetchStats();
        } else {
            showToast(data.message || "Failed to apply overclock parameters.", false);
        }
    } catch (error) {
        console.error("Error applying overclock:", error);
        showToast("Network error. Failed to reach the rig API.", false);
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalText;
    }
}

// Prefill the "Set settings for all GPUs" card: a value is shown only when
// every GPU has the same one (mixed/empty -> left blank = unchanged on apply).
// Skipped while the user is editing (dirty) so auto-refresh never wipes input.
// "0" is the hive token for "no value here" (unlocked clock / no limit), so it
// normalises to blank when comparing GPUs.
function ocUniformValue(list) {
    if (!Array.isArray(list) || list.length === 0) return "";
    const vals = [...new Set(list.map(v => String(v).trim() === "0" ? "" : String(v).trim()))];
    return vals.length === 1 ? vals[0] : "";
}

// GPUs hold DIFFERENT values for this field, so the input is shown blank.
function ocFieldVaries(list) {
    if (!Array.isArray(list) || list.length < 2) return false;
    const real = list.map(v => String(v).trim()).filter(v => v && v !== "0");
    return real.length > 0 && ocUniformValue(list) === "";
}

// Build the all-GPU payload from the inputs + the per-GPU lists the rig
// reported. CLEARABLE fields (power limit, locked clocks) send their reset
// value when left blank, which is only correct when the GPUs agree on one
// value. RIG6 carries LCLOCK "1650x7 + 1485" and RIG1/RIG2 carry PLIMIT
// "130x6 + 90x2": those inputs are blank because the values VARY, and the old
// blank -> reset behaviour wiped the core/mem locks and the power limits of
// every card on the rig the moment Apply was pressed (cards jumped to stock
// clocks/limits = the "consumption is wrong" jumps). Blank + varied now means
// "keep each GPU's own value" - the list is echoed back untouched.
function buildAllOcPayload(values, baseline, clearable) {
    const payload = {};
    for (const [key, raw] of Object.entries(values)) {
        let v = String(raw == null ? "" : raw).trim();
        const list = Array.isArray(baseline && baseline[key]) ? baseline[key].map(x => String(x).trim()) : [];
        if (v === "" && clearable.includes(key) && ocFieldVaries(list)) {
            const keep = list.join(" ").trim();
            if (keep) v = keep;
        }
        if (v !== "" || clearable.includes(key)) payload[key] = v;
    }
    return payload;
}

let _ocAllBaseline = null;

function prefillAllOc() {
    if (window._ocAllDirty) return;
    const nv = activeOverclocks?.nvidia;
    if (!nv) return;
    const uniform = ocUniformValue;
    _ocAllBaseline = {
        core: nv.core || [], lcore: nv.lcore || [], mem: nv.mem || [],
        lmem: nv.lmem || [], pl: nv.pl || [], fan: nv.fan || []
    };
    for (const [id, key] of [['nvAllCore', 'core'], ['nvAllLcore', 'lcore'], ['nvAllMem', 'mem'],
                             ['nvAllLmem', 'lmem'], ['nvAllPl', 'pl'], ['nvAllFan', 'fan']]) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.value = uniform(nv[key]);
        const varies = ocFieldVaries(nv[key]);
        el.dataset.varies = varies ? "1" : "";
        el.placeholder = varies ? "varies on this rig" : "";
        el.dataset.variesTip = varies
            ? `GPUs do not share one value (${(nv[key] || []).join(" ")}). Leave blank to keep each GPU's current value; typing a number sets every GPU to it.`
            : "";
        el.title = el.dataset.variesTip;
    }
    // Laptop GPUs report power.limit as [N/A] and refuse -pl outright, so the
    // PL field only ever produces "Not Supported" in /var/log/nvidia-oc.log.
    const gpus = (lastStatsData && lastStatsData.gpus) || [];
    const plEl = document.getElementById('nvAllPl');
    if (plEl && gpus.length) {
        const laptopOnly = !gpus.some(g => g.pl_supported !== false);
        plEl.dataset.laptopTip = laptopOnly
            ? "Every card on this rig locks its own power limit (laptop GPU): a power limit set here is reported as Not Supported and stored as no-limit."
            : "";
        plEl.title = [plEl.dataset.variesTip, plEl.dataset.laptopTip].filter(Boolean).join(" ");
    }
    const delay = String(nv.delay ?? "").trim();
    document.getElementById('nvAllDelay').value = delay === "0" ? "" : delay;
    document.getElementById('nvAllLed').checked = nv.led === "1";
    document.getElementById('nvAllPill').checked = nv.pill === "1";
    document.getElementById('nvAllP0').checked = nv.p0 === "1";
    document.getElementById('nvAllIdle').checked = nv.idle === "1";
}

// Apply the all-GPU overclock card: only filled clock/power fields are sent,
// flags/delay/LEDs always reflect the checkbox states (rig-wide in HiveOS)
async function submitAllOverclock() {
    const fields = {
        core: 'nvAllCore', lcore: 'nvAllLcore', mem: 'nvAllMem', lmem: 'nvAllLmem',
        pl: 'nvAllPl', fan: 'nvAllFan', delay: 'nvAllDelay'
    };
    // Offsets (core/mem), fan and delay: an empty field means "leave as is".
    // PL and the locked clocks carry a reset value (0), so they are ALWAYS sent
    // - dropping the empty field made a cleared power limit un-clearable: the
    // conf kept the old number and the form showed it again after Apply (RIG6)
    const CLEARABLE = ['pl', 'lcore', 'lmem'];
    if (!_ocAllBaseline) {
        // No per-GPU baseline yet (stats never fetched): a blank CLEARABLE field
        // would be sent as the reset value and wipe locks/limits we cannot see.
        showToast("Waiting for the rig's current overclock values, try again in a moment.", false);
        return;
    }
    const inputs = {};
    for (const [key, id] of Object.entries(fields)) inputs[key] = document.getElementById(id).value;
    const payload = { brand: 'NVIDIA', gpu: 'all', ...buildAllOcPayload(inputs, _ocAllBaseline, CLEARABLE) };
    payload.led = document.getElementById('nvAllLed').checked ? '1' : '0';
    payload.pill = document.getElementById('nvAllPill').checked ? '1' : '0';
    payload.p0 = document.getElementById('nvAllP0').checked ? '1' : '0';
    payload.idle = document.getElementById('nvAllIdle').checked ? '1' : '0';

    const btn = document.getElementById('ocAllApplyBtn');
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Saving...`;
    try {
        const response = await apiFetch('/api/overclock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (response.ok && data.success) {
            showToast(data.message, true);
            bootstrap.Modal.getOrCreateInstance(document.getElementById('ocAllContainer')).hide();
            window._ocAllDirty = false; // allow the next stats fetch to re-prefill saved values
            fetchStats();
        } else {
            showToast(data.message || "Failed to apply overclock parameters.", false);
        }
    } catch (error) {
        console.error("Error applying all-GPU overclock:", error);
        showToast("Network error. Failed to reach the rig API.", false);
    } finally {
        btn.disabled = false;
        btn.innerHTML = original;
    }
}

// Check for updates on GitHub
async function checkUpdate(isManual = false) {
    try {
        const response = await apiFetch('/api/update/check');
        if (response.status === 401) {
            if (isManual) showToast("Unauthorized. Please authorize your session first.", false);
            return;
        }
        
        if (response.ok) {
            const data = await response.json();
            if (data.success && data.update_available) {
                document.getElementById('remoteVersionText').textContent = 'v' + data.remote_version;
                document.getElementById('updateBanner').classList.remove('d-none');
                if (isManual) {
                    showToast(`New update found! v${data.remote_version} is available.`, true);
                }
            } else {
                document.getElementById('updateBanner').classList.add('d-none');
                if (isManual) {
                    showToast(`Your dashboard is already up to date (v${data.local_version}).`, true);
                }
            }
        } else {
            if (isManual) showToast("Failed to communicate with update checker API.", false);
        }
    } catch (error) {
        console.error("Failed to check for updates:", error);
        if (isManual) showToast("Network error checking for updates.", false);
    }
}

// ---------------- Cluster Update ----------------
// One unified table for every update kind (panel / GPU drivers / Hive OS /
// system packages): each component has its own checkbox column, so different
// rigs can be ticked for different things in the same run. Versions for all
// of them come from a single /api/version call per rig; a run first finishes
// all drivers/hiveos/packages background jobs (they die with the panel
// process, so they must not overlap a panel restart) and only then pulls
// panel updates, self rig LAST because its restart kills this very page.

let cuLatest = null;        // latest panel release on GitHub (null = unknown)
let cuRigInfo = {};         // rigId -> {version, driver, hiveos, driver_latest, hiveos_latest, packages_upgradable, packages_lists_age, err}
let cuChecked = new Set();  // "rigId|component" pairs ticked for update
let cuBusy = false;         // an update run is in progress
let cuRunId = 0;            // guards against stale async refreshes
let cuLoadedOnce = false;   // a refresh landed with a live session
let cuJobs = {};            // rigId -> {panel|drivers|hiveos|packages: job|null}
let cuRunPlan = {};         // rigId -> [components] of the running update (progress accounting)
let cuBannerOverride = '';  // explicit phase text for the banner; '' = derive from state
let cuDriverPick = {};      // rigId -> driver version picked in the list (overrides 'latest')
let cuDriverList = null;    // {items, ts} cached from GET /api/update/drivers/list (items=[] on empty)
let cuDriverListRig = null; // rig whose driver picker modal is open
let cuDriverListLoading = false;
const CU_COMPONENTS = ['panel', 'drivers', 'hiveos', 'packages'];
const CU_COMPONENT_HINTS = {
    panel: 'Dashboard software: pulls the latest release from GitHub and restarts (miners not affected).',
    drivers: 'Runs nvidia-driver-update — the miner pauses and restarts automatically (10-20 min per rig).',
    hiveos: 'Runs Hive OS selfupgrade (apt) — takes several minutes; reboot the rig afterwards if the kernel was updated.',
    packages: 'System packages: apt-get update + apt-get upgrade — services may be restarted; reboot the rig if a new kernel was installed.'
};
const CU_COMPONENT_LABELS = {
    panel: 'Panel', drivers: 'GPU Drivers', hiveos: 'Hive OS', packages: 'Packages'
};
// apt indexes older than this make the package counter unreliable (a rig
// that never ran apt-get update sees stale numbers) — such a rig is never
// treated as "up to date" so the update job can still refresh it
const CU_PACKAGES_LISTS_FRESH = 24 * 3600;

const cuSleep = (ms) => new Promise(r => setTimeout(r, ms));

function verTuple(v) {
    const parts = String(v || '').match(/\d+/g);
    return parts ? parts.slice(0, 4).map(Number) : null;
}

// -1 / 0 / 1 — semver-ish compare of dotted numeric versions
function verCompare(a, b) {
    const ta = verTuple(a), tb = verTuple(b);
    if (!ta || !tb) return 0;
    for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
        const x = ta[i] || 0, y = tb[i] || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

function cuPair(rigId, comp) { return rigId + '|' + comp; }

function cuCompVersion(rigId, comp) {
    const info = cuRigInfo[rigId] || {};
    if (comp === 'drivers') return info.driver || '';
    if (comp === 'hiveos') return info.hiveos || '';
    if (comp === 'packages') return ''; // packages have no version — only a count
    return info.version || null;
}

// Number of apt packages waiting for an upgrade on a rig (null = unknown)
function cuPackagesCount(rigId) {
    const info = cuRigInfo[rigId] || {};
    return (typeof info.packages_upgradable === 'number') ? info.packages_upgradable : null;
}

// Age of the rig's apt indexes in seconds (null = unknown)
function cuPackagesListsAge(rigId) {
    const info = cuRigInfo[rigId] || {};
    return (typeof info.packages_lists_age === 'number') ? info.packages_lists_age : null;
}

function cuPackagesAgeText(rigId) {
    const age = cuPackagesListsAge(rigId);
    if (age == null) return 'apt index age unknown';
    if (age < 3600) return 'apt index ' + Math.max(1, Math.round(age / 60)) + ' min old';
    if (age < 86400) return 'apt index ' + Math.round(age / 3600) + ' h old';
    return 'apt index ' + Math.round(age / 86400) + ' days old';
}

function cuCompLatest(rigId, comp) {
    const info = cuRigInfo[rigId] || {};
    if (comp === 'drivers') return info.driver_latest || '';
    if (comp === 'hiveos') return info.hiveos_latest || '';
    if (comp === 'packages') return '';
    return cuLatest;
}

function cuCompUpToDate(rigId, comp) {
    if (comp === 'drivers' && cuDriverPick[rigId]) {
        // an explicitly picked version is an instruction — never skip it as
        // "up to date", even when it equals or is older than the installed one
        return false;
    }
    if (comp === 'packages') {
        // nothing to upgrade AND the index is fresh enough to trust that
        const count = cuPackagesCount(rigId);
        const age = cuPackagesListsAge(rigId);
        if (count === null) return false;
        if (count > 0) return false;
        return age == null ? false : age < CU_PACKAGES_LISTS_FRESH;
    }
    const v = cuCompVersion(rigId, comp), latest = cuCompLatest(rigId, comp);
    return !!(v && latest && verCompare(v, latest) >= 0);
}

async function cuFetchLatest() {
    try {
        const res = await fetch('/api/update/check');
        if (res.status === 401) return { err: 'HTTP 401' };
        if (res.ok) {
            const data = await res.json();
            if (data.success) return data.remote_version;
        }
    } catch (e) { /* GitHub unreachable */ }
    return null;
}

// One /api/version call carries all three versions + latest driver/hiveos
async function cuFetchVersion(rigId, isSelf, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const url = isSelf ? '/api/version'
            : '/api/remote/' + encodeURIComponent(rigId) + '/api/version';
        const res = await fetch(url, { signal: ctrl.signal });
        if (res.status === 401) return { err: 'HTTP 401' };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data.success || !data.version) throw new Error('Invalid payload');
        return {
            version: data.version,
            driver: data.driver || '', driver_latest: data.driver_latest || '',
            hiveos: data.hiveos || '', hiveos_latest: data.hiveos_latest || '',
            packages_upgradable: (typeof data.packages_upgradable === 'number') ? data.packages_upgradable : null,
            packages_lists_age: (typeof data.packages_lists_age === 'number') ? data.packages_lists_age : null
        };
    } catch (e) {
        if (e && e.name === 'AbortError') return { err: 'Timed out' };
        return { err: String(e.message || e) };
    } finally {
        clearTimeout(timer);
    }
}

let cuLatestRetryTimer = null, cuLatestRetries = 0;

// Background job states of all components on one rig ({panel,drivers,hiveos})
async function cuFetchJobs(rigId, isSelf, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const url = isSelf ? '/api/update/status'
            : '/api/remote/' + encodeURIComponent(rigId) + '/api/update/status';
        const res = await fetch(url, { signal: ctrl.signal });
        if (res.status === 401) return { err: 'HTTP 401' };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data.success) throw new Error('Invalid payload');
        return data.jobs || {};
    } catch (e) {
        if (e && e.name === 'AbortError') return { err: 'Timed out' };
        return { err: String(e.message || e) };
    } finally {
        clearTimeout(timer);
    }
}

function cuTabVisible() {
    return activeView === 'dashboard' && activeDashTab === 'updates';
}

// Refresh the latest release + every rig's versions and repaint the table
async function refreshClusterUpdate() {
    if (!cuTabVisible() || cuBusy) return;
    const runId = ++cuRunId;
    const rigs = (clusterData && clusterData.rigs) || [];
    renderCuRows();
    const jobs = [cuFetchLatest()].concat(rigs.map(r => cuFetchVersion(r.id, r.is_self)));
    const results = await Promise.all(jobs);
    if (runId !== cuRunId) return; // a newer refresh/update superseded us
    // A 401 anywhere means the session is gone — stop without caching garbage,
    // so the post-login retry (from loadClusterData) can run again
    if (results.some(r => r && r.err === 'HTTP 401')) {
        showLoginOverlay();
        return;
    }
    cuLatest = (typeof results[0] === 'string') ? results[0] : null;
    rigs.forEach((r, i) => {
        const res = results[i + 1];
        const prev = cuRigInfo[r.id] || {};
        if (res && res.version) {
            cuRigInfo[r.id] = {
                version: res.version, driver: res.driver || '', hiveos: res.hiveos || '',
                driver_latest: res.driver_latest || '', hiveos_latest: res.hiveos_latest || '',
                packages_upgradable: res.packages_upgradable,
                packages_lists_age: res.packages_lists_age,
                err: ''
            };
        } else {
            // keep versions captured during an update run (panel restarts fail loudly)
            cuRigInfo[r.id] = {
                version: prev.version || null, driver: prev.driver || '', hiveos: prev.hiveos || '',
                driver_latest: prev.driver_latest || '', hiveos_latest: prev.hiveos_latest || '',
                packages_upgradable: prev.packages_upgradable,
                packages_lists_age: prev.packages_lists_age,
                err: (res && res.err) || 'Unreachable'
            };
        }
    });
    cuLoadedOnce = true;
    // Hydrate job states from the rigs: a page reload wipes cuJobs while
    // drivers/hiveos/packages jobs keep running (and the persisted outcomes of
    // a recent run would be lost too). Running jobs are adopted, finished ones
    // only within 30 min so yesterday's results don't haunt the table. cuBusy
    // is NOT set — the banner reports the detected run, the UI stays usable.
    const jobStates = await Promise.all(rigs.map(r =>
        cuFetchJobs(r.id, r.is_self, 8000).catch(() => null)));
    if (runId !== cuRunId) return;
    rigs.forEach((r, i) => {
        const st = jobStates[i];
        if (!st || st.err) return;
        const jobs = { ...(cuJobs[r.id] || {}) };
        let adopted = false;
        CU_COMPONENTS.forEach(c => {
            const j = st[c];
            if (!j) return;
            if (j.running || (j.finished_at && Date.now() / 1000 - j.finished_at < 1800)) {
                jobs[c] = j;
                adopted = true;
            }
        });
        if (adopted) cuJobs[r.id] = jobs;
    });
    renderCuRows();
    // The backend serves /api/version without blocking now; 'latest' values are
    // detected in a background thread and fill in ~10-30s after a panel restart
    // (right after it the first fetch carries empty driver/hiveos latest).
    // Re-poll a couple of times so the tab catches them without a manual Refresh;
    // a rig without hiveos.farm connectivity never fills - retries stay bounded.
    const missingLatest = rigs.some(r => {
        const i = cuRigInfo[r.id];
        return i && !i.err && (!i.driver_latest || !i.hiveos_latest);
    });
    if (cuTabVisible() && missingLatest && cuLatestRetries < 2) {
        clearTimeout(cuLatestRetryTimer);
        cuLatestRetries++;
        cuLatestRetryTimer = setTimeout(() => {
            if (cuTabVisible()) refreshClusterUpdate();
        }, cuLatestRetries === 1 ? 10000 : 20000);
    } else if (!missingLatest) {
        cuLatestRetries = 0;
    }
}

// Select-all checkbox cell for one component column
function cuCheckCellHtml(rig, comp) {
    const selectable = rig.is_self || rig.online;
    const pair = cuPair(rig.id, comp);
    const checked = cuChecked.has(pair);
    return '<input type="checkbox" class="form-check-input m-0 cu-comp-check" data-rig="' +
        escapeHtml(rig.id) + '" data-comp="' + comp + '"' + (checked ? ' checked' : '') +
        ((selectable && !cuBusy) ? '' : ' disabled') +
        ' title="Update ' + escapeHtml(CU_COMPONENT_LABELS[comp]) + ' on this rig">';
}

// Version cell for one component: ONE horizontal line — current version badge
// + latest available version (or job state during a run), never stacked
function cuCompInfoHtml(rig, comp) {
    if (comp === 'packages') return cuPackagesInfoHtml(rig);
    const info = cuRigInfo[rig.id] || {};
    const job = (cuJobs[rig.id] || {})[comp];
    const v = cuCompVersion(rig.id, comp);
    const picked = comp === 'drivers' ? (cuDriverPick[rig.id] || '') : '';
    const latest = picked || cuCompLatest(rig.id, comp);
    const what = comp === 'panel' ? 'Dashboard version on this rig'
        : comp === 'drivers' ? 'NVIDIA driver version on this rig'
        : 'Hive OS package version on this rig';
    const outdated = v && latest && (picked ? picked !== v : verCompare(v, latest) < 0);
    const badge = v
        ? '<span class="badge ' + (outdated
            ? 'bg-warning-glow border border-warning text-warning'
            : 'bg-success-glow border border-success text-success') +
          ' cu-version-badge" title="' + escapeHtml(what + (cuCompLatest(rig.id, comp) ? ' — latest available: v' + cuCompLatest(rig.id, comp) : ' — latest unknown')) +
          '">v' + escapeHtml(v) + '</span>'
        : '<span class="badge bg-secondary-subtle text-secondary-emphasis cu-version-badge" title="' +
          escapeHtml(info.err || (what + ' — unknown')) + '">—</span>';
    let tail = '', cls = 'text-muted';
    if (job && job.running) {
        tail = '<i class="bi bi-arrow-repeat cu-status-spin me-1"></i>updating...';
        cls = 'text-warning';
    } else if (job && job.ok === true) {
        tail = '<i class="bi bi-check-circle-fill me-1"></i>done';
        cls = 'text-success';
    } else if (job && job.ok === false) {
        const tailLog = (job.log_tail || '').slice(-600);
        tail = '<i class="bi bi-x-circle-fill me-1"></i>failed' +
            (job.exit_code != null ? ' (exit ' + job.exit_code + ')' : '');
        cls = 'text-danger';
        var failTitle = ' title="' + escapeHtml(tailLog || ('exit code ' + job.exit_code)) + '"';
    } else if (job && job.err) {
        tail = '<i class="bi bi-plug me-1"></i>error';
        cls = 'text-danger';
        var failTitle = ' title="' + escapeHtml(job.err) + '"';
    } else if (picked) {
        tail = '<span title="Version picked in the driver list — press Update to install it">\u2192 v' +
            escapeHtml(picked) + '</span>';
        cls = 'text-info fw-semibold';
    } else if (outdated) {
        // short "→ vX" tail (details in the tooltip + Updates column) so the
        // fixed-width version columns hold it without clipping at any state
        tail = '<span title="Latest available version">\u2192 v' + escapeHtml(latest) + '</span>';
        cls = 'text-warning fw-semibold';
    } else if (v && !latest) {
        tail = '<span title="Latest available version could not be detected">latest version unknown</span>';
    } else if (v) {
        tail = '<span title="Up to date"><i class="bi bi-check-circle-fill me-1"></i>up to date</span>';
        cls = 'text-success';
    } // v==='' : badge already explains (no NVIDIA GPU / unknown)
    // Driver picker: a small chevron next to the version — opens the list of
    // versions and lets the user pick the exact one for the next update run.
    let pickBtn = '';
    if (comp === 'drivers' && !(job && job.running) && (rig.is_self || rig.online) && !cuBusy) {
        pickBtn = '<button type="button" class="btn btn-link btn-sm p-0 ms-1 text-decoration-none lh-1 cu-driver-pick-btn" ' +
            'title="Choose a specific driver version for this rig" ' +
            'onclick="cuOpenDriverPicker(event, \'' + escapeHtml(rig.id) + '\')">' +
            '<i class="bi bi-chevron-down small"></i></button>';
    }
    return '<span class="d-inline-flex align-items-center gap-2 text-nowrap">' + badge +
        (tail ? ' <span class="small ' + cls + '"' + (typeof failTitle !== 'undefined' ? failTitle : '') + '>' +
            tail + '</span>' : '') + pickBtn + '</span>';
}

// ----- driver version picker (Updates tab, drivers column) ------------------
// One list of versions (the self rig's view of the Hive collection + NVIDIA
// archive) is shared by all rows; picking a version for a rig overrides the
// automatic 'latest' target and ticks the rig's drivers checkbox. The list
// is cached for 10 minutes; failed loads are not cached (next open retries).
async function cuOpenDriverPicker(ev, rigId) {
    ev.preventDefault();
    ev.stopPropagation();
    cuDriverListRig = rigId;
    const rig = ((clusterData && clusterData.rigs) || []).find(r => r.id === rigId);
    document.getElementById('cuDriverModalRig').textContent = rig ? (rig.name || rig.id) : rigId;
    document.getElementById('cuDriverSearch').value = '';
    await cuLoadDriverList();
    bootstrap.Modal.getOrCreateInstance(document.getElementById('cuDriverModal')).show();
}

async function cuLoadDriverList(force) {
    if (!force && cuDriverList && Date.now() - cuDriverList.ts < 600000) {
        renderCuDriverRows();
        return;
    }
    cuDriverList = null;
    cuDriverListLoading = true;
    renderCuDriverRows();
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 45000);
        const res = await fetch('/api/update/drivers/list', { signal: ctrl.signal });
        clearTimeout(timer);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            cuDriverList = { items: data.items || [], ts: Date.now() };
        }
    } catch (e) { /* archives unreachable — error state is rendered, not cached */ }
    cuDriverListLoading = false;
    renderCuDriverRows();
}

function renderCuDriverRows() {
    const host = document.getElementById('cuDriverList');
    if (!host) return;
    if (cuDriverListLoading) {
        host.innerHTML = '<div class="text-center text-muted py-4">' +
            '<i class="bi bi-arrow-repeat cu-status-spin me-1"></i>Loading versions from the driver archives...</div>';
        return;
    }
    if (!cuDriverList) {
        host.innerHTML = '<div class="text-center text-danger py-4">Could not load the version list ' +
            '(driver archives unreachable). Close and reopen to retry.</div>';
        return;
    }
    const filter = (document.getElementById('cuDriverSearch').value || '').trim();
    let items = cuDriverList.items || [];
    if (filter) items = items.filter(it => (it.v || '').indexOf(filter) !== -1);
    if (!items.length) {
        host.innerHTML = '<div class="text-center text-muted py-4">' +
            (filter ? 'No versions match "' + escapeHtml(filter) + '"' : 'No versions available') + '</div>';
        return;
    }
    const rigId = cuDriverListRig;
    const installed = rigId ? cuCompVersion(rigId, 'drivers') : '';
    const newest = items[0].v;
    host.innerHTML = items.map(it =>
        '<button type="button" class="list-group-item list-group-item-action d-flex align-items-center justify-content-between py-1 px-3" ' +
        'onclick="cuPickDriverVersion(\'' + it.v + '\')">' +
        '<span class="font-monospace">v' + escapeHtml(it.v) + '</span>' +
        '<span class="d-flex gap-1">' +
        (it.v === installed ? '<span class="badge bg-success-glow border border-success text-success small">installed</span>' : '') +
        (it.v === newest ? '<span class="badge bg-warning-glow border border-warning text-warning small">latest</span>' : '') +
        (it.hive ? '<span class="badge bg-info-subtle border border-info text-info small" ' +
            'title="Hosted by Hive — smaller no-compat32 package">hive</span>' : '') +
        '</span></button>').join('');
}

function cuPickDriverVersion(v) {
    const rigId = cuDriverListRig;
    if (!rigId) return;
    const rig = ((clusterData && clusterData.rigs) || []).find(r => r.id === rigId);
    const name = rig ? (rig.name || rig.id) : rigId;
    bootstrap.Modal.getOrCreateInstance(document.getElementById('cuDriverModal')).hide();
    const installed = cuCompVersion(rigId, 'drivers');
    if (installed && v === installed) {
        delete cuDriverPick[rigId];
        showToast('v' + v + ' is already installed on ' + name + '.', true);
        renderCuRows();
        return;
    }
    cuDriverPick[rigId] = v;
    if (rig && (rig.is_self || rig.online)) cuChecked.add(cuPair(rigId, 'drivers'));
    renderCuRows();
    showToast('Driver v' + v + ' will be installed on ' + name + ' — press Update to run.', true);
}

function cuClearDriverPick() {
    if (cuDriverListRig) delete cuDriverPick[cuDriverListRig];
    bootstrap.Modal.getOrCreateInstance(document.getElementById('cuDriverModal')).hide();
    renderCuRows();
}

// Packages cell: there is no version to show — the badge carries the number
// of apt packages waiting for an upgrade ("0" = nothing to do). The index
// age travels in the tooltip: a rig that never ran apt-get update reports
// stale numbers.
function cuPackagesInfoHtml(rig) {
    const info = cuRigInfo[rig.id] || {};
    const job = (cuJobs[rig.id] || {}).packages;
    const count = cuPackagesCount(rig.id);
    const ageTxt = cuPackagesAgeText(rig.id);
    let badge, tail = '', cls = 'text-muted', failTitle = '';
    if (count === null) {
        badge = '<span class="badge bg-secondary-subtle text-secondary-emphasis cu-version-badge" title="' +
            escapeHtml(info.err || 'Package list unavailable') + '">—</span>';
        tail = '<span title="Could not read the package list">unknown</span>';
    } else if (count > 0) {
        const tip = count + ' package(s) can be upgraded (' + ageTxt + ')';
        badge = '<span class="badge bg-warning-glow border border-warning text-warning cu-version-badge" title="' +
            escapeHtml(tip) + '">' + count + '</span>';
        tail = '<span title="' + escapeHtml(tip) + '">updates</span>';
        cls = 'text-warning fw-semibold';
    } else {
        const tip = 'All packages up to date (' + ageTxt + ')';
        badge = '<span class="badge bg-success-glow border border-success text-success cu-version-badge" title="' +
            escapeHtml(tip) + '">0</span>';
        tail = '<span title="' + escapeHtml(tip) + '"><i class="bi bi-check-circle-fill me-1"></i>up to date</span>';
        cls = 'text-success';
    }
    if (job && job.running) {
        tail = '<i class="bi bi-arrow-repeat cu-status-spin me-1"></i>updating...';
        cls = 'text-warning';
    } else if (job && job.ok === true) {
        tail = '<i class="bi bi-check-circle-fill me-1"></i>done';
        cls = 'text-success';
    } else if (job && job.ok === false) {
        const tailLog = (job.log_tail || '').slice(-600);
        tail = '<i class="bi bi-x-circle-fill me-1"></i>failed' +
            (job.exit_code != null ? ' (exit ' + job.exit_code + ')' : '');
        cls = 'text-danger';
        failTitle = ' title="' + escapeHtml(tailLog || ('exit code ' + job.exit_code)) + '"';
    } else if (job && job.err) {
        tail = '<i class="bi bi-plug me-1"></i>error';
        cls = 'text-danger';
        failTitle = ' title="' + escapeHtml(job.err) + '"';
    }
    return '<span class="d-inline-flex align-items-center gap-2 text-nowrap">' + badge +
        (tail ? ' <span class="small ' + cls + '"' + failTitle + '>' + tail + '</span>' : '') + '</span>';
}

// Whole-row status: offline, run progress, else a summary of what's outdated
function cuRowStatusHtml(rig) {
    if (!rig.is_self && !rig.online) {
        return '<span class="text-danger" title="' + escapeHtml(rig.last_error || '') +
            '"><i class="bi bi-plug me-1"></i>Offline</span>';
    }
    const jobs = (cuJobs[rig.id] || {});
    const running = CU_COMPONENTS.filter(c => jobs[c] && jobs[c].running);
    if (running.length) {
        return '<span class="text-warning"><i class="bi bi-arrow-repeat cu-status-spin me-1"></i>Updating: ' +
            escapeHtml(running.map(c => CU_COMPONENT_LABELS[c]).join(', ')) + '</span>';
    }
    const failed = CU_COMPONENTS.filter(c => jobs[c] && jobs[c].ok === false);
    const ok = CU_COMPONENTS.filter(c => jobs[c] && jobs[c].ok === true);
    if (ok.length || failed.length) {
        if (!failed.length) {
            return '<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>Done</span>';
        }
        return '<span class="' + (ok.length ? 'text-warning' : 'text-danger') + '"><i class="bi bi-x-circle-fill me-1"></i>' +
            failed.length + ' failed' + (ok.length ? ', ' + ok.length + ' ok' : '') + '</span>';
    }
    // idle: summarize what could be updated on this rig
    const outdated = CU_COMPONENTS.filter(c => {
        if (c === 'packages') return (cuPackagesCount(rig.id) || 0) > 0;
        if (c === 'drivers' && cuDriverPick[rig.id]) return cuDriverPick[rig.id] !== cuCompVersion(rig.id, c);
        const v = cuCompVersion(rig.id, c), latest = cuCompLatest(rig.id, c);
        return v && latest && verCompare(v, latest) < 0;
    });
    const known = CU_COMPONENTS.filter(c => c === 'packages'
        ? cuPackagesCount(rig.id) !== null
        : !!cuCompVersion(rig.id, c));
    if (!known.length) {
        return '<span class="text-muted" title="' + escapeHtml((cuRigInfo[rig.id] || {}).err || '') +
            '"><i class="bi bi-dash-circle me-1"></i>Versions unknown</span>';
    }
    if (outdated.length) {
        // count only — which components is shown by the per-column "→ vX" tails
        // and kept in the tooltip (fixed-width Updates column must not clip)
        return '<span class="text-warning" title="' +
            escapeHtml(outdated.map(c => CU_COMPONENT_LABELS[c]).join(', ')) +
            '"><i class="bi bi-arrow-down-circle-fill me-1"></i>' + outdated.length + ' update' +
            (outdated.length > 1 ? 's' : '') + ' ready</span>';
    }
    return '<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>All components up to date</span>';
}

// Availability badge in its own column: THIS RIG / Online / Offline
function cuAvailabilityHtml(rig) {
    if (rig.is_self) {
        return '<span class="badge bg-success-glow border border-success text-success">THIS RIG</span>';
    }
    if (rig.online) {
        return '<span class="badge bg-success-glow border border-success text-success">Online</span>';
    }
    return '<span class="badge bg-danger-glow border border-danger text-danger" title="' +
        escapeHtml(rig.last_error || '') + '">Offline</span>';
}

function renderCuRows() {
    const tbody = document.getElementById('cuTbody');
    if (!tbody) return;
    // Latest panel-release badge lives in the header (GitHub reachability)
    const badge = document.getElementById('cuLatestBadge');
    if (badge) {
        if (cuLatest) {
            badge.textContent = 'panel latest v' + cuLatest;
            badge.className = 'badge bg-success-glow border border-success text-success small';
            badge.title = 'Latest dashboard release published on GitHub';
        } else {
            badge.textContent = 'panel latest: unknown';
            badge.className = 'badge bg-warning-glow border border-warning text-warning small';
            badge.title = 'GitHub unreachable — cannot determine the latest dashboard release';
        }
    }
    const rigs = ((clusterData && clusterData.rigs) || []).slice().sort(naturalRigCompare);
    if (!rigs.length) {
        tbody.innerHTML = '<tr><td colspan="11" class="text-center text-muted py-3">Loading versions...</td></tr>';
        syncCuSelectAllBoxes();
        cuPaintUpdateButton();
        return;
    }
    tbody.innerHTML = rigs.map(rig => {
        const compTds = CU_COMPONENTS.map(c =>
            '<td class="text-center align-middle cu-check-col">' + cuCheckCellHtml(rig, c) + '</td>' +
            '<td class="align-middle">' + cuCompInfoHtml(rig, c) + '</td>').join('');
        return '<tr' + ((rig.is_self || rig.online) ? '' : ' class="opacity-50"') + '>' +
            '<td class="align-middle" title="' + escapeHtml(rig.host_label || '') + '">' +
            '<span class="fw-semibold">' + escapeHtml(rig.name || rig.id) + '</span></td>' +
            '<td class="align-middle">' + cuAvailabilityHtml(rig) + '</td>' +
            compTds +
            '<td class="align-middle">' + cuRowStatusHtml(rig) + '</td></tr>';
    }).join('');
    cuPaintBanner();
    syncCuSelectAllBoxes();
    cuPaintUpdateButton();
}

function syncCuSelectAllBoxes() {
    const rigs = ((clusterData && clusterData.rigs) || []).filter(r => r.is_self || r.online);
    CU_COMPONENTS.forEach(comp => {
        const box = document.getElementById('cuAll' + comp.charAt(0).toUpperCase() + comp.slice(1));
        if (!box) return;
        const checkedCount = rigs.filter(r => cuChecked.has(cuPair(r.id, comp))).length;
        box.checked = rigs.length > 0 && checkedCount === rigs.length;
        box.indeterminate = checkedCount > 0 && checkedCount < rigs.length;
        box.disabled = cuBusy;
    });
}

function cuPaintUpdateButton() {
    const btn = document.getElementById('cuUpdateBtn');
    if (!btn) return;
    if (cuBusy) {
        btn.disabled = true;
        btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Updating...';
    } else {
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-arrow-down-circle-fill"></i> Update';
    }
}

// Progress line above the table while an update run is in progress — and when
// running jobs were detected on the rigs after a page reload (hydration).
// Everything is derived from cuJobs + cuRunPlan, so every poll repaints the
// numbers for free: "2/5 done, 3 running — GPU Drivers ×2, Panel ×3".
function cuRunProgress() {
    const planKeys = Object.keys(cuRunPlan);
    const sources = planKeys.length
        ? planKeys.map(id => ({ rig: id, comps: cuRunPlan[id] }))
        : Object.keys(cuJobs).map(id => ({ rig: id, comps: CU_COMPONENTS.filter(c => (cuJobs[id] || {})[c]) }));
    const pairs = [];
    sources.forEach(({ rig, comps }) => comps.forEach(c => {
        const job = (cuJobs[rig] || {})[c];
        if (!job) return;
        pairs.push({ rig, comp: c, running: !!job.running, settled: job.running === false });
    }));
    const runningPairs = pairs.filter(p => p.running);
    return {
        total: pairs.length,
        done: pairs.filter(p => p.settled).length,
        running: runningPairs.length,
        runningPairs
    };
}

// Wait-indicator banner above the table while a run is in progress
function cuSetBanner(text) {
    cuBannerOverride = text || '';
    cuPaintBanner();
}

function cuPaintBanner() {
    const banner = document.getElementById('cuRunBanner');
    if (!banner) return;
    const { total, done, running, runningPairs } = cuRunProgress();
    if (!running && !cuBusy) {
        banner.classList.add('d-none');
        return;
    }
    const compNames = {};
    runningPairs.forEach(p => { compNames[p.comp] = (compNames[p.comp] || 0) + 1; });
    const runningTxt = Object.keys(compNames).map(c =>
        CU_COMPONENT_LABELS[c] + ' \u00d7' + compNames[c]).join(', ');
    let text = cuBannerOverride;
    if (!text) {
        text = cuBusy
            ? 'Cluster update: ' + done + '/' + total + ' done' +
              (running ? ', ' + running + ' running' : '') +
              (runningTxt ? ' — ' + runningTxt : '')
            : 'Updates running on rigs (detected after page reload): ' + done + '/' + total + ' done' +
              (running ? ', ' + running + ' running' : '') +
              (runningTxt ? ' — ' + runningTxt : '');
    }
    document.getElementById('cuRunBannerText').textContent = text;
    const bar = document.getElementById('cuRunProgressBar');
    if (bar) {
        const pct = total ? Math.round(done / total * 100) : 0;
        bar.style.width = Math.max(pct, running ? 6 : 100) + '%';
        bar.classList.toggle('progress-bar-animated', running > 0);
    }
    banner.classList.remove('d-none');
}

// Start one component job on one rig (self direct, peers through SSH proxy)
async function cuStartJob(rig, comp, password) {
    const url = rig.is_self ? '/api/update/pull'
        : '/api/remote/' + encodeURIComponent(rig.id) + '/api/update/pull';
    // drivers: a version picked in the list overrides the automatic 'latest'
    const version = comp === 'drivers' ? (cuDriverPick[rig.id] || '') : '';
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(version ? { password: password, component: comp, version: version }
                                         : { password: password, component: comp })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            return { running: false, ok: false, exit_code: null, log_tail: '',
                     err: data.message || ('HTTP ' + res.status) };
        }
        return { running: true, ok: null, exit_code: null, log_tail: '' };
    } catch (e) {
        return { running: false, ok: false, exit_code: null, log_tail: '', err: 'Network error' };
    }
}

// Phase 1 of a run: poll every started drivers/hiveos/packages job until it
// finishes or the deadline hits (miner keeps running for hiveos/packages,
// pauses for drivers). A rig that stops answering mid-run (flapping wifi,
// proxy hiccup) must not freeze the whole run: after 8 consecutive failed
// polls (~30s) its in-flight jobs are settled as unverifiable and the
// remaining rigs keep going.
async function cuWaitComponentJobs(targets) {
    const deadline = Date.now() + 25 * 60 * 1000;
    const errStreak = {};
    while (targets.length && Date.now() < deadline) {
        await cuSleep(4000);
        const states = await Promise.all(targets.map(r => cuFetchJobs(r.id, r.is_self, 8000)));
        targets.forEach((r, i) => {
            const st = states[i];
            if (st && !st.err) {
                errStreak[r.id] = 0;
                cuJobs[r.id] = { ...(cuJobs[r.id] || {}), ...st };
            } else {
                errStreak[r.id] = (errStreak[r.id] || 0) + 1;
                if (errStreak[r.id] >= 8) {
                    // panel unreachable for ~30s+ — the job states can no
                    // longer be verified; show that instead of an eternal
                    // "updating..." spinner
                    const jobs = cuJobs[r.id] || {};
                    CU_COMPONENTS.forEach(c => {
                        if (jobs[c] && jobs[c].running) {
                            jobs[c] = { ...jobs[c], running: false, ok: null, exit_code: null,
                                        err: 'panel unreachable during the update run — verify the result on the rig' };
                        }
                    });
                }
            }
        });
        renderCuRows();
        const allSettled = targets.every(r =>
            (cuRunPlan[r.id] || []).filter(c => c !== 'panel').every(c => {
                const j = (cuJobs[r.id] || {})[c];
                return j && !j.running;
            }));
        if (allSettled) break;
    }
}

// Phase 2 of a run: panel updates — pull + poll /api/version until the rig
// reports the target release (the panel restarts in between, so failed polls
// are expected and tolerated). Self rig must go last: its restart kills this page.
async function cuUpdatePanelOneRig(rig, password) {
    const setJob = (job) => { cuJobs[rig.id] = { ...(cuJobs[rig.id] || {}), panel: job }; renderCuRows(); };
    // Success is reaching cuLatest when GitHub told us the target release;
    // otherwise ANY version change from the pre-pull baseline (GitHub being
    // unreachable must not turn a successful update into a false 'timed out').
    let before = (cuRigInfo[rig.id] || {}).version || null;
    const fresh = await cuFetchVersion(rig.id, rig.is_self, 8000);
    if (fresh && fresh.version) before = fresh.version;
    const started = await cuStartJob(rig, 'panel', password);
    if (!started.running) { setJob(started); return false; }
    setJob({ running: true, ok: null, exit_code: null, log_tail: '' });
    const deadline = Date.now() + 120000;
    let sawGap = false; // a failed poll = the panel was seen restarting
    while (Date.now() < deadline) {
        await cuSleep(3000);
        const v = await cuFetchVersion(rig.id, rig.is_self, 8000);
        if (v && v.version) {
            const reached = cuLatest
                ? verCompare(v.version, cuLatest) >= 0
                : (before ? v.version !== before : sawGap);
            if (reached) {
                setJob({ running: false, ok: true, exit_code: 0, log_tail: '' });
                cuRigInfo[rig.id] = { ...(cuRigInfo[rig.id] || {}), version: v.version, err: '' };
                return true;
            }
            // old build still answering — restart pending, keep spinning
        } else {
            sawGap = true;
        }
    }
    setJob({ running: false, ok: false, exit_code: null, log_tail: '', err: 'Timed out waiting for restart' });
    return false;
}

async function runClusterUpdate() {
    if (cuBusy) return;
    const password = document.getElementById('cuPassword').value.trim();
    const all = (clusterData && clusterData.rigs) || [];
    // rigId -> [components] from the per-column checkboxes
    const wanted = {};
    all.forEach(r => {
        const comps = CU_COMPONENTS.filter(c => cuChecked.has(cuPair(r.id, c)));
        if (comps.length) wanted[r.id] = comps;
    });
    if (!Object.keys(wanted).length) {
        showToast('Select at least one component to update.', false);
        return;
    }
    if (!password) {
        showToast('Please enter your access password to confirm the update.', false);
        return;
    }
    // Skip components that are already on the newest known version
    const plan = {};  // rigId -> [components actually to run]
    const rigById = {};
    all.forEach(r => { rigById[r.id] = r; });
    let skipped = 0;
    Object.keys(wanted).forEach(rigId => {
        const r = rigById[rigId];
        if (!r || (!r.is_self && !r.online)) return;
        const comps = wanted[rigId].filter(c => {
            if (!cuCompUpToDate(rigId, c)) return true;
            skipped++;
            return false;
        });
        if (comps.length) plan[rigId] = comps;
    });
    if (!Object.keys(plan).length) {
        showToast('All selected rigs are already up to date.', true);
        return;
    }
    const planNames = Object.keys(plan).map(id =>
        (rigById[id].name || id) + ' (' + plan[id].map(c => CU_COMPONENT_LABELS[c]).join(' + ') + ')').join(', ');
    const skippedNote = skipped ? ' (' + skipped + ' already up to date will be skipped)' : '';
    const hasDrivers = Object.values(plan).some(cs => cs.includes('drivers'));
    const hasHiveos = Object.values(plan).some(cs => cs.includes('hiveos'));
    const hasPanel = Object.values(plan).some(cs => cs.includes('panel'));
    const hasPackages = Object.values(plan).some(cs => cs.includes('packages'));
    // explicit driver picks travel in the confirmation so the run is verifiable
    const driverTargets = Object.keys(plan)
        .filter(id => plan[id].includes('drivers') && cuDriverPick[id])
        .map(id => (rigById[id].name || id) + ' \u2192 v' + cuDriverPick[id]);
    let warn = '';
    if (hasDrivers) warn += ' Driver updates pause mining on each rig for 10-20 minutes — do not reboot the rigs meanwhile.';
    if (hasHiveos) warn += ' Hive OS upgrade runs apt over several minutes — reboot rigs afterwards if the kernel was updated.';
    if (hasPackages) warn += ' Package updates run apt upgrade — system services may be restarted and a new kernel may be installed (reboot the rigs afterwards).';
    if (hasPanel) warn += ' Panel updates restart the dashboards (miners are not affected).';
    if (hasPanel && (hasDrivers || hasHiveos || hasPackages)) warn += ' Panel pulls start only after all driver/Hive OS/package jobs finish.';
    const msg = 'Start updates on ' + Object.keys(plan).length + ' rig(s): ' + planNames + skippedNote + '.' +
        (driverTargets.length ? ' Driver targets: ' + driverTargets.join(', ') + '.' : '') + warn;
    if (!confirm(msg)) return;

    cuBusy = true;
    cuRunId++; // invalidate any in-flight version refresh
    cuRunPlan = {}; // progress accounting: what this run is supposed to update
    Object.keys(plan).forEach(rigId => {
        cuRunPlan[rigId] = plan[rigId].slice();
        const jobs = {};
        plan[rigId].forEach(c => { jobs[c] = { running: true, ok: null, exit_code: null, log_tail: '' }; });
        cuJobs[rigId] = { ...(cuJobs[rigId] || {}), ...jobs };
    });
    renderCuRows();

    // Phase 1: drivers/hiveos background jobs (they die with the panel process,
    // so they must never overlap a panel restart)
    const compTargets = [];
    Object.keys(plan).forEach(rigId => {
        if (plan[rigId].some(c => c !== 'panel')) compTargets.push(rigById[rigId]);
    });
    const startResults = await Promise.all(compTargets.map(async r => {
        const comps = plan[r.id].filter(c => c !== 'panel');
        const results = await Promise.all(comps.map(c => cuStartJob(r, c, password)));
        results.forEach((st, i) => {
            cuJobs[r.id] = { ...(cuJobs[r.id] || {}), [comps[i]]: st };
        });
        return true;
    }));
    renderCuRows();
    if (compTargets.length) await cuWaitComponentJobs(compTargets);

    // Phase 2: panel pulls — peers first, this rig last (its restart kills the page)
    const panelPeers = Object.keys(plan).filter(id => plan[id].includes('panel') && !rigById[id].is_self);
    const panelSelf = Object.keys(plan).find(id => plan[id].includes('panel') && rigById[id].is_self);
    if (panelPeers.length || panelSelf) {
        if (panelSelf) {
            cuJobs[panelSelf] = { ...(cuJobs[panelSelf] || {}), panel: { running: true, ok: null, exit_code: null, log_tail: '' } };
        }
        const peerResults = await Promise.all(panelPeers.map(id => cuUpdatePanelOneRig(rigById[id], password)));
        const selfResult = panelSelf ? await cuUpdatePanelOneRig(rigById[panelSelf], password) : null;
        const results = peerResults.concat(selfResult === null ? [] : [selfResult]);
        const okCount = results.filter(Boolean).length;
        const failCount = results.length - okCount;
        if (panelSelf) {
            showToast('Cluster update finished: ' + okCount + ' updated' +
                (failCount ? ', ' + failCount + ' failed' : '') + ' — reloading dashboard...', failCount === 0);
            setTimeout(() => window.location.reload(), 3000);
            return; // cuBusy stays true — the page reloads anyway
        }
        finishCount(okCount, failCount, results.length);
        return;
    }

    const okCount = Object.keys(plan).filter(id =>
        plan[id].every(c => (cuJobs[id] || {})[c] && (cuJobs[id] || {})[c].ok === true)).length;
    const totalComps = Object.values(plan).reduce((s, cs) => s + cs.length, 0);
    finishCount(okCount, totalComps - okCount, totalComps);
}

function finishCount(okCount, failCount, total) {
    cuBusy = false;
    cuRunPlan = {};
    cuDriverPick = {}; // picks were consumed by this run
    document.getElementById('cuPassword').value = '';
    cuChecked.clear();
    cuSetBanner('');
    renderCuRows();
    showToast('Update run finished: ' + okCount + ' ok' +
        (failCount ? ', ' + failCount + ' failed (see cell tooltips for the log)' : '') + '.',
        failCount === 0);
    if (okCount) refreshClusterUpdate(); // repaint fresh versions
}

// Load tuning settings on authorization
async function loadTuningSettings() {
    // independent of the awaits below: a slow /api/watchdog or /api/autofan
    // (remote rigs go through the SSH proxy) must not leave the card in
    // "Loading..." forever
    loadHardwareWatchdog();
    try {
        const wdRes = await apiFetch('/api/watchdog');
        if (wdRes.ok) {
            const wdData = await wdRes.json();
            if (wdData.success) {
                document.getElementById('wdEnabled').value = wdData.wd_enabled;
                // wd_min_hashrate arrives canonical in kH/s; pick a readable unit
                const khs = Number(wdData.wd_min_hashrate_khs ?? wdData.wd_min_hashrate) || 0;
                const unitPicker = document.getElementById('wdUnit');
                const wdUnits = [[1e9, 'TH/s'], [1e6, 'GH/s'], [1e3, 'MH/s'], [1, 'kH/s']];
                let mult = 1;
                for (const [m, name] of wdUnits) {
                    if (khs >= m) { mult = m; break; }
                }
                unitPicker.value = String(mult);
                const shown = parseFloat((khs / mult).toFixed(2));
                document.getElementById('wdMinHashrate').value = shown > 0 ? shown : '';
                const rst = parseInt(wdData.wd_restart_min, 10), rb = parseInt(wdData.wd_reboot_min, 10);
                if (rst > 0 && rb > 0) {
                    document.getElementById('wdHint').textContent =
                        `On low hashrate: miner restart after ${rst} min, then rig reboot after ${rb} min.`;
                }
            }
        }
        
        const afRes = await apiFetch('/api/autofan');
        if (afRes.ok) {
            const afData = await afRes.json();
            if (afData.success) {
                window._afData = afData;
                applyAutofanData(afData);
            }
        }
        
        
        loadFsheets();
    } catch (error) {
        console.error("Failed to load tuning configs:", error);
    }
}

// ---------- Hardware watchdog (kernel-freeze auto-reset via systemd RuntimeWatchdogSec) ----------
function renderSysWatchdog(d) {
    const sw = document.getElementById('swdtSwitch');
    const badge = document.getElementById('swdtStateBadge');
    const info = document.getElementById('swdtInfo');
    if (!d || !d.success) {
        sw.disabled = true;
        sw.checked = false;
        info.textContent = 'Status unknown';
        return;
    }
    if (!d.available) {
        sw.disabled = true;
        sw.checked = false;
        badge.className = 'badge rounded-pill text-bg-secondary ms-1';
        badge.textContent = 'N/A';
        badge.classList.remove('d-none');
        info.textContent = 'No hardware watchdog device on this rig.';
        return;
    }
    sw.disabled = false;
    sw.checked = !!d.enabled;
    const active = String(d.hw_state || '') === 'active';
    badge.className = 'badge rounded-pill ms-1 ' + (active ? 'text-bg-success' : 'text-bg-secondary');
    badge.textContent = active ? 'Active' : 'Inactive';
    badge.classList.remove('d-none');
    const parts = [String(d.identity || 'watchdog')];
    if (d.hw_timeout > 0) parts.push('timeout ' + d.hw_timeout + ' s');
    info.textContent = parts.join(' · ');
}

async function loadHardwareWatchdog() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
        const res = await apiFetch('/api/syswatchdog', { signal: ctrl.signal });
        renderSysWatchdog(res.ok ? await res.json() : null);
    } catch (error) {
        renderSysWatchdog(null);
    } finally {
        clearTimeout(timer);
    }
}

// ---------- OC presets (algo-bound GPU overclock, rig all-GPU form values) ----------

// Per-GPU list value ("280 0 100 280") renders as a compact token row where
// untouched positions (0) show as "·"
function ocFieldHtml(v) {
    const s = String(v || '').trim();
    if (!s) return '';
    if (!s.includes(' ')) return escapeHtml(s);
    return s.split(/\s+/).map(t => (t === '0' ? '·' : escapeHtml(t))).join(' ');
}
function ocSummaryHtml(v) {
    const parts = [];
    if (String(v.core || '').trim()) parts.push('Core +' + ocFieldHtml(v.core) + ' MHz');
    if (String(v.lcore || '').trim()) parts.push('Core lock ' + ocFieldHtml(v.lcore) + ' MHz');
    if (String(v.mem || '').trim()) parts.push('Mem +' + ocFieldHtml(v.mem) + ' MHz');
    if (String(v.lmem || '').trim()) parts.push('Mem lock ' + ocFieldHtml(v.lmem) + ' MHz');
    if (String(v.pl || '').trim()) parts.push('PL ' + ocFieldHtml(v.pl) + ' W');
    if (String(v.fan || '').trim() && v.fan !== '0') parts.push('Fan ' + ocFieldHtml(v.fan) + '%');
    const flags = [];
    if (v.led === '1') flags.push('LED off');
    if (v.pill === '1') flags.push('Pill');
    if (v.p0 === '1') flags.push('P0');
    if (v.idle === '1') flags.push('Idle low');
    if (v.delay && v.delay !== '0') flags.push('Delay ' + escapeHtml(v.delay) + 's');
    if (flags.length) parts.push(flags.join(', '));
    return parts.join(' · ');
}

// Algorithms for the binding dropdown: live miner algo, flight sheet algos,
// algorithms already bound to presets
function ocAlgoOptions() {
    const algos = new Set();
    if (lastStatsData && lastStatsData.miner_algo) algos.add(String(lastStatsData.miner_algo).toLowerCase());
    if (Array.isArray(window._ocPresets)) window._ocPresets.forEach(p => { if (p.algo) algos.add(String(p.algo).toLowerCase()); });
    if (window._fsData && Array.isArray(window._fsData.fsheets)) {
        window._fsData.fsheets.forEach(f => (f.items || []).forEach(it => { if (it.algo) algos.add(String(it.algo).toLowerCase()); }));
    }
    return [...algos].sort();
}

function ocAlgoSelectHtml(p) {
    const options = ['<option value="" title="Not bound to an algorithm">—</option>']
        .concat(ocAlgoOptions().map(a =>
            `<option value="${escapeHtml(a)}"${a === String(p.algo || '') ? ' selected' : ''}>${escapeHtml(a)}</option>`));
    if (p.algo && !ocAlgoOptions().includes(String(p.algo))) {
        options.push(`<option value="${escapeHtml(p.algo)}" selected>${escapeHtml(p.algo)}</option>`);
    }
    return `<select class="form-select form-select-sm bg-dark-input text-white border-secondary-subtle oc-algo-select" data-oc-id="${p.id}" title="Auto-applies this preset when the rig mines the chosen algorithm">${options.join('')}</select>`;
}

// Per-GPU values, fans-Advanced style: the common clock fields accept one
// number (every GPU) or a space-separated list (value per GPU order, 0 =
// leave that GPU unchanged). Each GPU row gets a sliders button opening an
// individual form whose OK writes tokens back into the list fields.
const OC_FIELD_COMMON_IDS = { core: 'ocPCore', lcore: 'ocPLcore', mem: 'ocPMem', lmem: 'ocPLmem',
                              pl: 'ocPPl', fan: 'ocPFan' };
const OC_PERGPU_FIELDS = ['core', 'lcore', 'mem', 'lmem', 'pl', 'fan'];
const OC_GPU_FIELD_IDS = { core: 'ocGCore', lcore: 'ocGLcore', mem: 'ocGMem',
                           lmem: 'ocGLmem', pl: 'ocGPl', fan: 'ocGFan' };

function ocGpuCount() {
    return (window._ocGpus || []).length;
}

// Token of `field` at GPU `idx` from a list/scalar/empty common input
function ocGpuToken(field, idx) {
    const raw = (document.getElementById(OC_FIELD_COMMON_IDS[field]) || {}).value || '';
    const toks = raw.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) return '';
    const t = toks.length === 1 ? toks[0] : (toks[idx] || '0');
    return t === '0' ? '' : t;
}

// Write `val` into GPU `idx` position of the field's list (scalar/empty input
// is expanded to a full list first; empty val stores the 0 "untouched" token)
function ocSetGpuToken(field, idx, val) {
    const el = document.getElementById(OC_FIELD_COMMON_IDS[field]);
    if (!el) return;
    const n = Math.max(ocGpuCount(), idx + 1);
    const toks = el.value.trim() ? el.value.trim().split(/\s+/) : [];
    const list = toks.length <= 1 ? Array(n).fill(toks[0] || '0') : toks.slice();
    while (list.length < n) list.push('0');
    list[idx] = String(val).trim() || '0';
    el.value = list.join(' ');
    ocUpdateHint(el);
}

// Caret helper (fans-Advanced parity): shows which GPU the caret position
// maps to; warns when a token sits beyond the GPU count
function ocUpdateHint(el) {
    const hint = document.getElementById('ocListHint');
    if (!hint || !el || !Object.values(OC_FIELD_COMMON_IDS).includes(el.id)) return;
    const raw = el.value;
    if (!raw.trim()) { hint.textContent = ''; hint.className = 'form-text small text-info'; return; }
    const toks = raw.trim().split(/\s+/);
    const caret = el.selectionStart == null ? raw.length : el.selectionStart;
    const before = raw.slice(0, caret);
    const idx = before.trim() ? before.trim().split(/\s+/).length - 1 : 0;
    const gpus = window._ocGpus || [];
    if (toks.length > gpus.length && gpus.length) {
        hint.textContent = `Out of GPU count range (rig has ${gpus.length})`;
        hint.className = 'form-text small text-warning';
        return;
    }
    const g = gpus[Math.min(idx, gpus.length - 1)];
    if (!g) { hint.textContent = ''; return; }
    hint.textContent = `GPU ${g.index}` + (g.bus ? ' · ' + g.bus : '') +
        (g.name ? ' · ' + g.name : '') + (toks.length > 1 ? `  (token ${idx + 1}/${toks.length})` : '');
    hint.className = 'form-text small text-info';
}

function bindOcListFields() {
    for (const id of Object.values(OC_FIELD_COMMON_IDS)) {
        const el = document.getElementById(id);
        if (!el || el.dataset.ocListBound) continue;
        el.dataset.ocListBound = '1';
        ['focus', 'input', 'click', 'keyup'].forEach(ev =>
            el.addEventListener(ev, () => ocUpdateHint(el)));
    }
}

function renderOcPerGpuRows() {
    const gpus = window._ocGpus || [];
    const strip = document.getElementById('ocGpuStrip');
    if (!strip) return;
    if (!gpus.length) {
        strip.innerHTML = '<span class="text-muted small py-1">No NVIDIA GPUs detected</span>';
        return;
    }
    strip.innerHTML = gpus.map(g => `
        <div class="text-center">
            <div class="small text-secondary mb-1" title="${escapeHtml((g.bus ? g.bus + ' · ' : '') + (g.name || ''))}">${g.index}</div>
            <button type="button" class="btn btn-xs btn-outline-secondary" data-oc-gpu-btn="${g.index}" title="Individual overclock for GPU ${g.index}${g.name ? ' · ' + escapeHtml(g.name) : ''} — values land in the GPU's list position">
                <i class="bi bi-toggles"></i>
            </button>
        </div>`).join('');
    strip.querySelectorAll('[data-oc-gpu-btn]').forEach(b =>
        b.addEventListener('click', () => showOcGpuModal(parseInt(b.dataset.ocGpuBtn, 10))));
}

// Individual OC dialog: prefilled from the GPU's list tokens; OK writes the
// tokens back into the common fields, Cancel leaves them untouched.
// Bootstrap cannot stack modals — the preset dialog hides while the GPU form
// is open and comes back (field values intact) when it closes.
let _ocGpuEditIndex = -1;
function bindOcGpuModal() {
    const gpuModal = document.getElementById('ocGpuModal');
    const ok = document.getElementById('ocGpuOkBtn');
    if (ok && !ok.dataset.bound) {
        ok.dataset.bound = '1';
        ok.addEventListener('click', () => {
            const idx = _ocGpuEditIndex;
            if (idx >= 0) {
                for (const [field, id] of Object.entries(OC_GPU_FIELD_IDS)) {
                    ocSetGpuToken(field, idx, document.getElementById(id).value);
                }
            }
            bootstrap.Modal.getOrCreateInstance(gpuModal).hide();
        });
    }
    if (gpuModal && !gpuModal.dataset.rebindBound) {
        gpuModal.dataset.rebindBound = '1';
        gpuModal.addEventListener('hidden.bs.modal', () => {
            if (gpuModal.dataset.reopenPreset === '1') {
                gpuModal.dataset.reopenPreset = '';
                bootstrap.Modal.getOrCreateInstance(document.getElementById('ocPresetModal')).show();
            }
        });
    }
}

function showOcGpuModal(idx) {
    const g = (window._ocGpus || [])[idx];
    if (!g) return;
    _ocGpuEditIndex = idx;
    document.getElementById('ocGpuModalTitle').innerHTML =
        `<i class="bi bi-toggles text-warning me-1"></i>GPU ${g.index}${g.name ? ' · ' + escapeHtml(g.name) : ''}`;
    for (const [field, id] of Object.entries(OC_GPU_FIELD_IDS)) {
        document.getElementById(id).value = ocGpuToken(field, idx);
    }
    const presetModal = document.getElementById('ocPresetModal');
    const gpuModal = document.getElementById('ocGpuModal');
    const presetOpen = presetModal.classList.contains('show');
    gpuModal.dataset.reopenPreset = presetOpen ? '1' : '';
    if (presetOpen) {
        bootstrap.Modal.getOrCreateInstance(presetModal).hide();
        presetModal.addEventListener('hidden.bs.modal', () =>
            bootstrap.Modal.getOrCreateInstance(gpuModal).show(), { once: true });
    } else {
        bootstrap.Modal.getOrCreateInstance(gpuModal).show();
    }
}

// Write values into the preset dialog (Edit prefills the preset's values,
// Add passes {} so every field starts empty). List and scalar values both go
// straight into the common fields (fans-Advanced list semantics).
function fillOcPresetForm(v) {
    const map = { ocPDelay: 'delay' };
    for (const [field, id] of Object.entries(OC_FIELD_COMMON_IDS)) map[id] = field;
    for (const [id, field] of Object.entries(map)) {
        const el = document.getElementById(id);
        if (el) el.value = String(v[field] ?? '');
    }
    const hint = document.getElementById('ocListHint');
    if (hint) hint.textContent = '';
    const flags = { ocPLed: 'led', ocPPill: 'pill', ocPP0: 'p0', ocPIdle: 'idle' };
    for (const [id, flag] of Object.entries(flags)) {
        const el = document.getElementById(id);
        if (el) el.checked = String(v[flag] ?? '0') === '1';
    }
}

// Edit mode: the dialog title follows the mode (New OC Preset / Edit OC
// Preset); Save sends the preset id via window._ocEditingId.
function setOcEditMode(p) {
    window._ocEditingId = p ? p.id : '';
    if (!p) window._ocEditingAlgo = '';
    const title = document.getElementById('ocPresetModalTitle');
    if (title) {
        title.innerHTML = p
            ? '<i class="bi bi-gpu-card text-warning me-2"></i>Edit OC Preset'
            : '<i class="bi bi-gpu-card text-warning me-2"></i>New OC Preset';
    }
}

// Preset add/edit dialog: opened from the Add button (every field starts
// empty — no live-OC prefill) or from the row Edit button (fields prefilled
// with the preset's values)
function showOcPresetModal(entry) {
    const isEdit = !!(entry && entry.id);
    window._ocEditingAlgo = isEdit ? String(entry.algo || '') : '';
    renderOcPerGpuRows();
    bindOcListFields();
    bindOcGpuModal();
    if (isEdit) {
        fillOcPresetForm(entry.values || {});
        document.getElementById('ocPresetName').value = entry.name || '';
    } else {
        fillOcPresetForm({});
        document.getElementById('ocPresetName').value = '';
    }
    setOcEditMode(isEdit ? entry : null);
    bootstrap.Modal.getOrCreateInstance(document.getElementById('ocPresetModal')).show();
}

function collectOcFormValues() {
    const name = document.getElementById('ocPresetName').value.trim();
    if (!name) {
        showToast("Enter a preset name first.", false);
        return null;
    }
    const val = id => document.getElementById(id).value.trim();
    const values = {
        led: document.getElementById('ocPLed').checked ? '1' : '0',
        pill: document.getElementById('ocPPill').checked ? '1' : '0',
        p0: document.getElementById('ocPP0').checked ? '1' : '0',
        idle: document.getElementById('ocPIdle').checked ? '1' : '0',
        delay: val('ocPDelay')
    };
    // clock fields carry fans-Advanced list semantics verbatim: one number =
    // every GPU, "a b c ..." = per GPU order (0 = unchanged)
    for (const field of Object.keys(OC_FIELD_COMMON_IDS)) {
        values[field] = val(OC_FIELD_COMMON_IDS[field]);
    }
    const payload = { name: name, algo: '', values: values };
    // Editing an existing preset: keep its algorithm binding
    if (window._ocEditingId) {
        payload.id = window._ocEditingId;
        payload.algo = window._ocEditingAlgo || '';
    }
    return payload;
}

async function loadOcPresetsList() {
    const container = document.getElementById('ocPresetsContainer');
    try {
        const response = await apiFetch('/api/oc-presets');
        const data = await response.json();
        if (response.ok && data.success) {
            window._ocPresets = data.presets || [];
            window._ocGpus = data.gpus || [];
            if (!window._ocPresets.length) {
                container.innerHTML = `<div class="text-center text-muted small py-4">No OC presets yet. Click Add to create one.</div>`;
                return;
            }

            let html = `
                <table class="table table-sm align-middle mb-0">
                    <colgroup><col style="width:12%"><col style="width:70px"><col style="width:14%"><col><col style="width:76px"><col style="width:184px"></colgroup>
                    <thead>
                        <tr class="small text-muted text-uppercase text-center">
                            <th>Preset</th>
                            <th>Status</th>
                            <th>Algorithm</th>
                            <th>Overclock</th>
                            <th title="Default preset: applied when no algorithm binding matches">Default</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>`;
            window._ocPresets.forEach(p => {
                const statusCell = p.active
                    ? `<span class="badge bg-warning-glow text-warning small" title="The overclock currently applied on the rig">ACTIVE</span>`
                    : `<span class="text-muted small">&mdash;</span>`;
                const defaultIcon = p.is_default
                    ? `<button type="button" class="btn btn-xs btn-link p-0 oc-default-btn text-warning" data-oc-id="${p.id}" title="Unset as default"><i class="bi bi-star-fill"></i></button>`
                    : `<button type="button" class="btn btn-xs btn-link p-0 oc-default-btn text-muted" data-oc-id="${p.id}" title="Set as default"><i class="bi bi-star"></i></button>`;
                html += `
                    <tr>
                        <td class="text-center"><span class="small fw-semibold oc-preset-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span></td>
                        <td class="text-center">${statusCell}</td>
                        <td>${ocAlgoSelectHtml(p)}</td>
                        <td><span class="small text-muted">${ocSummaryHtml(p.values || {}) || '<span class="fst-italic">empty</span>'}</span></td>
                        <td class="text-center">${defaultIcon}</td>
                        <td class="text-center text-nowrap">
                            <button type="button" class="btn btn-xs btn-outline-success px-2 oc-apply-btn" data-oc-id="${p.id}" title="Apply these overclock values now">
                                <i class="bi bi-play-circle-fill"></i> Apply
                            </button>
                            <button type="button" class="btn btn-xs btn-outline-primary px-2 oc-edit-btn" data-oc-id="${p.id}" title="Edit these overclock values">
                                <i class="bi bi-pencil"></i>
                            </button>
                            <button type="button" class="btn btn-xs btn-outline-danger px-2 oc-delete-btn" data-oc-id="${p.id}" title="Delete OC preset">
                                <i class="bi bi-trash"></i>
                            </button>
                        </td>
                    </tr>`;
            });
            html += '</tbody></table>';
            container.innerHTML = `<div class="table-responsive oc-preset-table">${html}</div>`;

            container.querySelectorAll('.oc-apply-btn').forEach(btn => {
                btn.addEventListener('click', function() { applyOcPreset(this.getAttribute('data-oc-id')); });
            });
            container.querySelectorAll('.oc-edit-btn').forEach(btn => {
                btn.addEventListener('click', function() {
                    const p = (window._ocPresets || []).find(x => x.id === this.getAttribute('data-oc-id'));
                    if (p) showOcPresetModal(p);
                });
            });
            container.querySelectorAll('.oc-delete-btn').forEach(btn => {
                btn.addEventListener('click', function() {
                    const p = (window._ocPresets || []).find(x => x.id === this.getAttribute('data-oc-id'));
                    if (p && confirm(`Delete OC preset "${p.name}"?`)) deleteOcPreset(p.id);
                });
            });
            container.querySelectorAll('.oc-default-btn').forEach(btn => {
                btn.addEventListener('click', function() {
                    const p = (window._ocPresets || []).find(x => x.id === this.getAttribute('data-oc-id'));
                    if (!p) return;
                    ocPresetPost('/api/oc-presets/default', { id: p.is_default ? '' : p.id },
                        "Network error changing the default OC preset.");
                });
            });
            container.querySelectorAll('.oc-algo-select').forEach(sel => {
                sel.addEventListener('change', function() {
                    const p = (window._ocPresets || []).find(x => x.id === this.getAttribute('data-oc-id'));
                    if (!p) return;
                    const previous = String(p.algo || '');
                    const algo = this.value;
                    if (algo === previous) return;
                    ocPresetPost('/api/oc-presets/bind', { id: p.id, algo: algo },
                        "Network error binding the OC preset.");
                });
            });
        } else {
            container.innerHTML = `<div class="text-danger small py-3 text-center">Failed to load OC presets.</div>`;
        }
    } catch (error) {
        container.innerHTML = `<div class="text-danger small py-3 text-center">Connection error.</div>`;
    }
}

async function ocPresetPost(path, body, failMsg) {
    try {
        const response = await apiFetch(path, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-Token': csrfToken
            },
            body: JSON.stringify(body)
        });
        const data = await response.json();
        if (response.ok && data.success) {
            showToast(data.message, true);
            loadOcPresetsList();
            fetchStats();
        } else {
            showToast(data.message || failMsg, false);
            loadOcPresetsList();
        }
    } catch (error) {
        showToast(failMsg, false);
    }
}

function applyOcPreset(id) { ocPresetPost('/api/oc-presets/apply', { id: id }, "Network error applying OC preset."); }
function deleteOcPreset(id) { ocPresetPost('/api/oc-presets/delete', { id: id }, "Network error deleting OC preset."); }

async function runDiagnostics() {
    const runBtn = document.getElementById('runDiagBtn');
    const origHTML = runBtn.innerHTML;
    runBtn.disabled = true;
    runBtn.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Running...`;

    document.getElementById('diagGatewayStatus').className = 'badge bg-secondary';
    document.getElementById('diagGatewayStatus').textContent = 'Testing...';
    document.getElementById('diagInternetStatus').className = 'badge bg-secondary';
    document.getElementById('diagInternetStatus').textContent = 'Testing...';
    document.getElementById('diagDnsStatus').className = 'badge bg-secondary';
    document.getElementById('diagDnsStatus').textContent = 'Testing...';
    document.getElementById('diagHiveApiStatus').className = 'badge bg-secondary';
    document.getElementById('diagHiveApiStatus').textContent = 'Testing...';
    document.getElementById('diagGpuLogs').textContent = 'Running system tests...';

    try {
        const res = await apiFetch('/api/diagnostics');
        if (res.ok) {
            const data = await res.json();
            if (data.success) {
                document.getElementById('diagGatewayIp').textContent = data.gateway_ip;
                
                const setBadge = (id, status) => {
                    const el = document.getElementById(id);
                    el.textContent = status;
                    el.className = `badge ${status === 'Online' || status === 'Working' || status === 'Reachable' ? 'bg-success' : 'bg-danger'}`;
                };
                
                setBadge('diagGatewayStatus', data.gateway_ping);
                setBadge('diagInternetStatus', data.internet_wan);
                setBadge('diagDnsStatus', data.dns_resolution);
                setBadge('diagHiveApiStatus', data.hiveos_api);
                document.getElementById('diagGpuLogs').textContent = data.gpu_logs;
            }
        } else {
            document.getElementById('diagGpuLogs').textContent = 'Diagnostics API request failed.';
        }
    } catch (e) {
        console.error(e);
        document.getElementById('diagGpuLogs').textContent = 'Connection timeout checking diagnostics.';
    } finally {
        runBtn.disabled = false;
        runBtn.innerHTML = origHTML;
    }
}

// ---------------- Cluster page ----------------

async function loadClusterData(silent = false) {
    if (!silent && !document.getElementById('clusterRigsContainer').dataset.loaded) {
        document.getElementById('clusterRigsContainer').innerHTML =
            '<div class="col-12 text-center py-5"><div class="spinner-border text-primary" role="status"></div><p class="mt-2 text-muted">Loading clusters...</p></div>';
    }
    try {
        const response = await fetch('/api/cluster/rigs');
        if (response.status === 401) {
            showLoginOverlay();
            return;
        }
        const data = await response.json();
        if (response.ok && data.success) {
            clusterData = data;
            // Heal drift: make the backend sync worker honor the interval chosen in the Sync dropdown
            const uiInterval = getAutoRefreshInterval('cluster');
            if (data.sync_interval && uiInterval >= 5 && data.sync_interval !== uiInterval) {
                pushSyncInterval(uiInterval);
            }
            renderCluster();
            // Keep sshpass availability warning on the accesses page up to date
            document.getElementById('sshpassWarning').classList.toggle('d-none', !!data.sshpass_available);
            // Guard states: full fetch once per page load (cluster card icons),
            // afterwards a cheap self-only refresh on every cluster poll
            loadGuardStates(guardStatesLoaded);
            // Cluster Update card: versions load lazily on the first authorized
            // cluster load while the Updates tab is open (the pre-login attempt
            // stops on 401 and retries here)
            if (cuTabVisible() && !cuLoadedOnce && !cuBusy) refreshClusterUpdate();
        }
    } catch (error) {
        if (!silent) {
            document.getElementById('clusterRigsContainer').innerHTML =
                '<div class="col-12"><div class="alert alert-danger text-center glass-card py-4"><i class="bi bi-wifi-off fs-1 d-block mb-2"></i><h4 class="alert-heading fw-bold">Failed to Load Cluster</h4><p class="mb-0 small">' + (error.message || '') + '</p></div></div>';
        }
    }
}

// Live "Last Sync" clock — ticks every second regardless of the cluster auto-refresh interval
function updateLastSyncDisplay() {
    const el = document.getElementById('clusterLastSync');
    if (!el || !clusterData || !(clusterData.last_sync > 0)) return;
    const ago = Math.max(0, Math.round((Date.now() / 1000) - clusterData.last_sync));
    el.textContent = ago < 60 ? ago + 's ago' : Math.round(ago / 60) + 'm ago';
    el.className = 'stat-value ' + (clusterData.last_sync_ok ? 'text-success-gradient' : 'text-danger-gradient');
}

// Natural sort by rig name: RIG1, RIG2, ..., RIG10 (numbers compared numerically)
function naturalRigCompare(a, b) {
    const an = String((a && (a.name || a.id)) || '').toLowerCase();
    const bn = String((b && (b.name || b.id)) || '').toLowerCase();
    const ap = an.split(/(\d+)/);
    const bp = bn.split(/(\d+)/);
    for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
        const x = ap[i], y = bp[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
            const d = parseInt(x, 10) - parseInt(y, 10);
            if (d) return d;
        } else if (x !== y) {
            return x < y ? -1 : 1;
        }
    }
    return 0;
}

function renderCluster() {
    if (!clusterData || !clusterData.rigs) return;
    const sortedRigs = clusterData.rigs.slice().sort(naturalRigCompare);
    const container = document.getElementById('clusterRigsContainer');
    container.dataset.loaded = '1';

    document.getElementById('clusterSyncStatus').textContent = clusterData.last_sync_message || '';
    const online = sortedRigs.filter(r => r.online).length;
    document.getElementById('clusterOnline').textContent = online + ' / ' + sortedRigs.length;
    // Keep the header rig/cluster dropdowns populated with all cluster rigs
    updateRigScopeUi();

    updateLastSyncDisplay();

    // Farm-wide totals: only online rigs count (offline stats are stale)
    let totalPower = 0, totalGpus = 0, tempSum = 0, tempCount = 0, totalMh = 0;
    sortedRigs.forEach(rig => {
        const stats = rig.stats;
        if (!stats || !rig.online) return;
        // cpu.hashrate is H/s -> MH/s is /1e6 (was /1000 = kH/s, 1000x overstated)
        totalMh += (stats.total_hashrate_mh || 0) + (stats.system && stats.system.cpu ? stats.system.cpu.hashrate / 1e6 : 0);
        (stats.gpus || []).forEach(g => {
            totalPower += g.power || 0;
            tempSum += g.temp || 0;
            tempCount += 1;
        });
        totalGpus += (stats.gpus || []).length;
    });
    document.getElementById('clusterTotalHashrate').innerHTML = fmtSpeedHtml(totalMh);
    document.getElementById('clusterTotalPower').textContent = totalPower.toFixed(1) + ' W';
    document.getElementById('clusterTotalGpus').textContent = totalGpus;
    const clusterAvgEl = document.getElementById('clusterAvgTemp');
    const clusterAvg = tempCount ? (tempSum / tempCount).toFixed(1) : 0;
    clusterAvgEl.textContent = clusterAvg + ' °C';
    clusterAvgEl.className = 'stat-value ' + (tempCount ? tempGradientClass(clusterAvg) : 'text-secondary-gradient');

    // Per-rig icon rows (v1.12.54): one block per rig in the Farm Cluster Overview
    // card — dashboard icons (GPU card / thermometer / fan), rig-wide averages,
    // extra fans and both uptimes. Updates on every cluster poll with the cards.
    const rigStatRows = document.getElementById('clusterRigStatRows');
    if (rigStatRows) {
        rigStatRows.innerHTML = sortedRigs.map(buildClusterRigStatBlock).join('');
    }

    // Cluster sections (rig groups) + unassigned rigs
    const clusters = clusterData.clusters || [];
    const rigById = {};
    sortedRigs.forEach(r => { rigById[r.id] = r; });
    const assigned = new Set();
    container.innerHTML = '';

    clusters.forEach(cl => {
        const members = (cl.rig_ids || []).map(id => rigById[id]).filter(Boolean).sort(naturalRigCompare);
        members.forEach(m => assigned.add(m.id));
        const section = document.createElement('div');
        section.className = 'col-12';
        section.innerHTML = `
            <div class="card glass-card">
                <div class="card-body">
                    <div class="d-flex flex-wrap justify-content-between align-items-center mb-3 gap-2">
                        <h3 class="h5 fw-bold mb-0 d-flex align-items-center gap-2">
                            <i class="bi bi-diagram-3-fill text-primary"></i> ${escapeHtml(cl.name)}
                            <span class="badge bg-secondary-subtle text-secondary-emphasis small">${members.length} rig${members.length === 1 ? '' : 's'}</span>
                        </h3>
                        <div class="d-flex gap-2">
                            <button class="btn btn-sm btn-outline-primary fw-semibold d-flex align-items-center gap-1" title="Add rigs to this cluster" onclick="openClusterRigsModal('${cl.id}')">
                                <i class="bi bi-plus-lg"></i> Add
                            </button>
                            <button class="btn btn-sm btn-outline-secondary" title="Rename cluster" onclick="openClusterModal('${cl.id}')">
                                <i class="bi bi-pencil"></i>
                            </button>
                            <button class="btn btn-sm btn-outline-danger" title="Delete cluster (rigs stay untouched)" onclick="deleteCluster('${cl.id}')">
                                <i class="bi bi-trash"></i>
                            </button>
                        </div>
                    </div>
                    <div class="row g-4">${members.length ? '' :
                        '<div class="col-12"><p class="text-muted small mb-0">No rigs in this cluster yet. Click Add to select rigs.</p></div>'}</div>
                </div>
            </div>`;
        const grid = section.querySelector('.row.g-4');
        members.forEach(m => grid.appendChild(buildRigCard(m)));
        container.appendChild(section);
    });

    const unassigned = sortedRigs.filter(r => !assigned.has(r.id));
    if (unassigned.length) {
        const section = document.createElement('div');
        section.className = 'col-12';
        section.innerHTML = `
            <div class="card glass-card">
                <div class="card-body">
                    <h3 class="h6 fw-bold mb-3 d-flex align-items-center gap-2">
                        <i class="bi bi-collection text-secondary"></i> Unassigned Rigs
                        <span class="badge bg-secondary-subtle text-secondary-emphasis small">${unassigned.length}</span>
                    </h3>
                    <div class="row g-4"></div>
                </div>
            </div>`;
        const grid = section.querySelector('.row.g-4');
        unassigned.forEach(m => grid.appendChild(buildRigCard(m)));
        container.appendChild(section);
    }

    if (!clusters.length) {
        const hint = document.createElement('div');
        hint.className = 'col-12';
        hint.innerHTML = '<div class="alert alert-info small border-info-subtle mb-0"><i class="bi bi-info-circle-fill"></i> ' +
            'Create a cluster with the Add button above, then tick the rigs (added on the SSH Accesses tab) to include.</div>';
        container.appendChild(hint);
    }
}

// Per-route connectivity dots (LAN / NB / JMP) for a cluster rig card.
// Green = route healthy (in use or probed reachable), red = down, gray = standby.
// The overall card badge stays ONLINE when at least one route works, OFFLINE
// when all configured routes are unavailable.
function buildRouteDots(rig, isSelf) {
    if (isSelf) {
        return '<div class="d-flex align-items-center gap-2 mb-2 route-dots">' +
            '<span class="d-flex align-items-center gap-1" title="This rig (local)"><span class="conn-dot conn-dot-ok"></span><span class="route-dot-label">LOCAL</span></span>' +
            '</div>';
    }
    const routes = rig.routes || [];
    if (!routes.length) return '';
    const order = { lan: 0, netbird: 1, jump: 2 };
    const labels = { lan: 'LAN', netbird: 'NB', jump: 'JMP' };
    // Aggregate multiple accesses of the same class: best state wins
    const byCls = {};
    routes.forEach(r => {
        const cls = r.cls || 'lan';
        const cur = byCls[cls];
        const score = x => (x.state === 'up' ? 3 : (x.state !== 'down' && x.probe === 'ok' ? 2 : (x.state === 'down' || x.probe === 'fail' ? 0 : 1)));
        if (!cur || score(r) > score(cur)) byCls[cls] = r;
    });
    const sorted = Object.keys(byCls).sort((a, b) => (order[a] ?? 9) - (order[b] ?? 9));
    return '<div class="d-flex align-items-center gap-3 mb-2 route-dots">' + sorted.map(cls => {
        const r = byCls[cls];
        const lat = r.latency_ms || r.probe_ms || 0;
        let dotCls, tip = labels[cls] || cls;
        if (r.state === 'up' || (r.state !== 'down' && r.probe === 'ok')) {
            dotCls = 'conn-dot-ok';
            tip += ' ' + (r.host || '') + (lat ? ' · ' + lat + 'ms' : '') + ' — reachable';
        } else if (r.state === 'down' || r.probe === 'fail') {
            dotCls = 'conn-dot-fail';
            tip += ' ' + (r.host || '') + (r.err ? ' — ' + r.err : ' — unreachable');
        } else {
            dotCls = 'conn-dot-unknown';
            tip += ' ' + (r.host || '') + ' — standby';
        }
        return '<span class="d-flex align-items-center gap-1" title="' + escapeHtml(tip) + '">' +
            '<span class="conn-dot ' + dotCls + '"></span><span class="route-dot-label">' + (labels[cls] || '?') + '</span></span>';
    }).join('') + '</div>';
}

// ---- Farm Cluster Overview: per-rig chip columns (v1.12.55) ----
// Clone of the rig dashboard GPU mini-cards (renderGpuMiniCards): one vertical
// chip column per rig — name / avg temp / avg fan / extra fans / rig uptime /
// miner uptime. Values come from the cached rig.stats.
function buildClusterRigStatBlock(rig) {
    const stats = rig.stats;
    const system = stats && stats.system ? stats.system : {};
    const isOnline = !!rig.online;
    const gpus = (stats && stats.gpus) || [];

    // Rig-wide averages: temperature + fan speed across all GPUs
    let avgTemp = null, avgFan = null;
    if (isOnline && gpus.length) {
        let tempSum = 0, fanSum = 0;
        gpus.forEach(g => { tempSum += parseFloat(g.temp) || 0; fanSum += parseFloat(g.fan) || 0; });
        avgTemp = tempSum / gpus.length;
        avgFan = fanSum / gpus.length;
    }

    // Extra (case) fans — same source as the dashboard Extra Fans stat (average duty %)
    const xf = (isOnline && stats) ? stats.extra_fans : null;

    // Uptimes: rig from system.uptime ("5h 12m"), miner from miner_uptime_s (null = stopped)
    const rigUpSec = isOnline ? uptimeSecondsFromStr(system.uptime) : null;
    const rigUp = isOnline ? fmtUptimeShort(system.uptime) : null;
    const minerUp = (isOnline && stats) ? stats.miner_uptime_s : null;

    // Chip color for fan-ish values — the exact GPU mini-card formula (hsl 130-v*1.3)
    const speedChipColor = v => {
        const h = Math.round(130 - v * 1.3);
        return 'color:hsl(' + h + ',85%,70%);border-color:hsla(' + h + ',85%,60%,0.45);background:hsla(' + h + ',85%,60%,0.08);';
    };
    const chip = (icon, text, style, cls, title) =>
        '<span class="mk-chip' + (cls ? ' ' + cls : '') + '"' +
        (title ? ' title="' + escapeHtml(title) + '"' : '') +
        (style ? ' style="' + style + '"' : '') +
        '><i class="bi ' + icon + '"></i> ' + text + '</span>';

    const dash = '&mdash;';
    const tempChip = (avgTemp !== null)
        ? chip('bi-thermometer-half', avgTemp.toFixed(1) + '&deg;C', '', 'mk-temp', 'Average temperature across all GPUs of the rig')
        : chip('bi-thermometer-half', dash, '', 'mk-temp mk-off', 'No GPU temperature data');
    const fanChip = (avgFan !== null && avgFan > 0)
        ? chip('bi-fan', avgFan.toFixed(1) + '%', speedChipColor(avgFan), '', 'Average fan speed across all GPUs of the rig')
        : chip('bi-fan', dash, '', 'mk-off', 'No GPU fan data');
    const xfChip = xf
        ? chip('bi-wind', xf.avg_duty + '%', xf.avg_duty > 0 ? speedChipColor(xf.avg_duty) : '', xf.avg_duty > 0 ? '' : 'mk-off',
               'Average speed of ' + xf.count + ' extra fan(s)' + (xf.source === 'mknet' ? ' (' + (xf.label || 'USB fan controller') + ')' : ''))
        : chip('bi-wind', dash, '', 'mk-off', 'No controllable (PWM) extra fans detected');
    // Fresh (<24h) uptime highlight: amber chip + soft pulse — a reboot / miner
    // restart under a day ago should catch the eye (v1.12.56)
    const FRESH_DAY = 86400;
    const freshStyle = 'color:#fbbf24;border-color:rgba(251,191,36,0.5);background:rgba(251,191,36,0.1);';
    const rigUpFresh = rigUp !== null && rigUpSec !== null && rigUpSec < FRESH_DAY;
    const rigUpChip = rigUp
        ? chip('bi-clock-history', rigUp, rigUpFresh ? freshStyle : '', rigUpFresh ? 'chip-fresh' : '',
               rigUpFresh ? 'Rig uptime — rebooted less than 24h ago' : 'System uptime of the rig')
        : chip('bi-clock-history', dash, '', 'mk-off', 'No uptime data');
    const minerUpFresh = minerUp != null && minerUp < FRESH_DAY;
    const minerUpChip = (minerUp != null)
        ? chip('bi-hourglass-split', fmtDurationShort(minerUp), minerUpFresh ? freshStyle : '', minerUpFresh ? 'chip-fresh' : '',
               minerUpFresh ? 'Miner started less than 24h ago' : 'Time since the miner started')
        : chip('bi-hourglass-split', (isOnline && stats) ? 'Stopped' : dash, '', 'mk-off',
               (isOnline && stats) ? 'Miner screen session is not running' : 'No miner data');

    const colTitle = escapeHtml(((rig.name || rig.id) + (rig.host_label ? ' \u00b7 ' + rig.host_label : '') + (isOnline ? '' : ' \u00b7 OFFLINE')));
    const name = escapeHtml(rig.name || rig.id);
    return '<div class="af-live-col" title="' + colTitle + '">' +
        '<span class="af-live-gpu' + (isOnline ? '' : ' mk-off') + '">' + name + '</span>' +
        tempChip + fanChip + xfChip + rigUpChip + minerUpChip +
        '</div>';
}

// Build a rig card column (used inside cluster sections and the unassigned group)
function buildRigCard(rig) {
    const stats = rig.stats;
    const system = stats && stats.system ? stats.system : {};
    const isOnline = !!rig.online;
    const gpuCount = stats && stats.gpus ? stats.gpus.length : null;
    // cpu.hashrate is H/s -> MH/s is /1e6 (was /1000 = kH/s, 1000x overstated)
    const totalHashMh = stats ? ((stats.total_hashrate_mh || 0) + (system.cpu ? system.cpu.hashrate / 1e6 : 0)) : 0;
    const totalHash = !stats ? 'n/a' : (isOnline ? fmtSpeed(totalHashMh) : '—');
    const power = stats ? (isOnline ? (stats.gpus || []).reduce((s, g) => s + (g.power || 0), 0).toFixed(1) + ' W' : '—') : 'n/a';
    const temps = stats && stats.gpus && stats.gpus.length
        ? (isOnline ? (stats.gpus.reduce((s, g) => s + (g.temp || 0), 0) / stats.gpus.length).toFixed(0) + ' °C' : '—') : 'n/a';
    const isSelf = !!rig.is_self;
    // Coin with the mining algorithm in parentheses
    const coinAlgo = isOnline
        ? escapeHtml((system.coin || 'None') + (stats && stats.miner_algo ? ' (' + stats.miner_algo + ')' : ''))
        : '—';

    const statusBadge = isSelf
        ? '<span class="badge bg-success-glow border border-success text-success">THIS RIG</span>'
        : (isOnline
            ? '<span class="badge bg-success-glow border border-success text-success"><span class="pulse-indicator"></span>ONLINE</span>'
            : '<span class="badge bg-danger-glow border border-danger text-danger" title="' + escapeHtml(rig.last_error || '') + '">OFFLINE</span>');

    const col = document.createElement('div');
    col.className = 'col-md-6 col-lg-4' + (isOnline ? '' : ' rig-offline');
    col.innerHTML = `
        <div class="card glass-card h-100 rig-card-clickable" onclick="openRigCard('${rig.id}')" title="Open rig dashboard">
            <div class="card-body d-flex flex-column">
                <div class="d-flex align-items-center gap-2 mb-2">
                    <h3 class="h6 fw-bold mb-0 text-truncate">${escapeHtml(rig.name || rig.id)}</h3>
                    ${statusBadge}
                    ${guardModeIconHtml(rig.id)}
                    <div class="ms-auto d-flex gap-1 flex-shrink-0">
                        <button class="btn btn-xs btn-outline-secondary" title="Edit rig" onclick="event.stopPropagation(); openRigModal('${rig.id}')">
                            <i class="bi bi-pencil"></i>
                        </button>
                        ${isSelf ? '' : '<button class="btn btn-xs btn-outline-danger" title="Remove rig" onclick="event.stopPropagation(); deleteRig(\'' + rig.id + '\')"><i class="bi bi-trash"></i></button>'}
                    </div>
                </div>
                <p class="small text-muted mb-2 text-truncate" title="${escapeHtml(rig.host_label || '')}">
                    <i class="bi bi-hdd-network me-1"></i>${escapeHtml(rig.host_label || '')}
                </p>
                ${buildRouteDots(rig, isSelf)}
                <div class="row g-2 mt-0 pt-2 border-top border-secondary-subtle text-center">
                    <div class="col-4">
                        <div class="small text-muted">GPUs</div>
                        <div class="fw-semibold small">${isOnline ? (gpuCount === null ? 'n/a' : gpuCount) : '—'}</div>
                    </div>
                    <div class="col-4">
                        <div class="small text-muted">Speed</div>
                        <div class="fw-semibold small text-primary-gradient fw-bold">${totalHash}</div>
                    </div>
                    <div class="col-4">
                        <div class="small text-muted">Temp</div>
                        <div class="fw-semibold small">${temps}</div>
                    </div>
                    <div class="col-4">
                        <div class="small text-muted">Miner</div>
                        <div class="fw-semibold small">${isOnline ? escapeHtml((system.active_miner || 'None') + (system.miner_running ? '' : ' (stopped)')) : '—'}</div>
                    </div>
                    <div class="col-4">
                        <div class="small text-muted">Coin</div>
                        <div class="fw-semibold small text-amber-gradient text-truncate" title="${coinAlgo}">${coinAlgo}</div>
                    </div>
                    <div class="col-4">
                        <div class="small text-muted">Power</div>
                        <div class="fw-semibold small text-danger-emphasis">${power}</div>
                    </div>
                </div>
            </div>
        </div>`;
    return col;
}

// Open a rig dashboard from a cluster card click (offline remote rigs are blocked)
window.openRigCard = function(rigId) {
    const rig = clusterData && clusterData.rigs ? clusterData.rigs.find(r => r.id === rigId) : null;
    if (rig && !rig.is_self && !rig.online) {
        showToast('Rig "' + (rig.name || rigId) + '" is offline.', false);
        return;
    }
    openRigDashboard(rigId);
};

// Open the dashboard view scoped to the selected rig
window.openRigDashboard = function(rigId) {
    switchRig(rigId);
    showView('dashboard');
};

window.syncNow = async function() {
    const spinner = document.getElementById('clusterSyncSpinner');
    const status = document.getElementById('clusterSyncStatus');
    spinner.classList.remove('d-none');
    status.textContent = 'Syncing...';
    try {
        await fetch('/api/cluster/sync/now', {
            method: 'POST',
            headers: { 'X-CSRF-Token': csrfToken }
        });
    } catch (e) { /* ignore */ }
    // Give the backend cycle a moment to land, then reload and restore the UI.
    // renderCluster() overwrites the placeholder with the real last-sync message;
    // the fallback only fires when the reload produced nothing (network error).
    setTimeout(async () => {
        await loadClusterData(true);
        spinner.classList.add('d-none');
        if (status.textContent === 'Syncing...') status.textContent = '';
    }, 2500);
};

// ---------------- Cluster create/rename/delete + membership ----------------

let editingClusterId = null;
let membershipClusterId = null;

function openClusterModal(clusterId) {
    editingClusterId = clusterId || null;
    const cl = clusterId && clusterData ? (clusterData.clusters || []).find(c => c.id === clusterId) : null;
    document.getElementById('clusterModalTitle').textContent = cl ? 'Edit Cluster' : 'Create Cluster';
    document.getElementById('clusterNameModalInput').value = cl ? cl.name : '';
    new bootstrap.Modal(document.getElementById('clusterModal')).show();
}
window.openClusterModal = openClusterModal;

async function saveClusterModal() {
    const name = document.getElementById('clusterNameModalInput').value.trim();
    if (!name) { showToast('Enter a cluster name.', false); return; }
    const url = editingClusterId ? '/api/cluster/update' : '/api/cluster/create';
    const payload = editingClusterId ? { id: editingClusterId, name: name } : { name: name };
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Cluster saved.' : 'Failed to save cluster.'), !!data.success);
        if (data.success) {
            bootstrap.Modal.getInstance(document.getElementById('clusterModal')).hide();
            loadClusterData(true);
        }
    } catch (e) {
        showToast('Network error saving cluster.', false);
    }
}

window.openClusterRigsModal = function(clusterId) {
    if (!clusterData || !clusterData.rigs) return;
    membershipClusterId = clusterId;
    const cl = (clusterData.clusters || []).find(c => c.id === clusterId);
    document.getElementById('clusterRigsModalName').textContent = cl ? cl.name : 'cluster';
    const memberSet = new Set((cl && cl.rig_ids) || []);
    const list = document.getElementById('clusterRigsCheckList');
    if (!clusterData.rigs.length) {
        list.innerHTML = '<div class="text-muted small py-2">No rigs yet. Add them on the SSH Accesses tab first.</div>';
    } else {
        list.innerHTML = clusterData.rigs.map(r => {
            const checked = memberSet.has(r.id) ? ' checked' : '';
            return '<div class="form-check d-flex align-items-center gap-2 py-1 mb-0">' +
                '<input class="form-check-input cluster-rig-check" type="checkbox" value="' + escapeHtml(r.id) + '" id="memb_' + escapeHtml(r.id) + '"' + checked + '>' +
                '<label class="form-check-label small flex-grow-1" for="memb_' + escapeHtml(r.id) + '">' +
                    '<span class="fw-semibold">' + escapeHtml(r.name || r.id) + '</span>' +
                    (r.is_self ? ' <span class="text-muted">(local)</span>' : '') +
                    (r.online ? '' : ' <span class="badge bg-danger-glow text-danger">OFFLINE</span>') +
                '</label></div>';
        }).join('');
    }
    new bootstrap.Modal(document.getElementById('clusterRigsModal')).show();
};

async function saveClusterRigs() {
    const ids = Array.from(document.querySelectorAll('.cluster-rig-check:checked')).map(cb => cb.value);
    try {
        const response = await fetch('/api/cluster/members', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: membershipClusterId, rig_ids: ids })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Membership updated.' : 'Failed to update membership.'), !!data.success);
        if (data.success) {
            bootstrap.Modal.getInstance(document.getElementById('clusterRigsModal')).hide();
            loadClusterData(true);
        }
    } catch (e) {
        showToast('Network error saving cluster membership.', false);
    }
}

window.deleteCluster = async function(clusterId) {
    const cl = (clusterData.clusters || []).find(c => c.id === clusterId);
    if (!confirm('Delete cluster "' + (cl ? cl.name : clusterId) + '"? The rigs themselves stay untouched.')) return;
    try {
        const response = await fetch('/api/cluster/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: clusterId })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Cluster deleted.' : 'Failed to delete cluster.'), !!data.success);
        if (data.success) {
            if (currentClusterId === clusterId) currentClusterId = null;
            loadClusterData(true);
        }
    } catch (e) {
        showToast('Network error deleting cluster.', false);
    }
};

// ---------------- Rig modal ----------------

function openRigModal(rigId) {
    editingRigId = rigId;
    const isSelf = rigId === null || (clusterData && clusterData.self_id === rigId);
    const rig = rigId && clusterData ? clusterData.rigs.find(r => r.id === rigId) : null;

    document.getElementById('rigModalTitle').textContent = rig ? ('Edit Rig: ' + rig.name) : 'Add Rig';
    document.getElementById('rigNameInput').value = rig ? rig.name : '';
    document.getElementById('rigHostLabelInput').value = rig ? (rig.host_label || '') : '';

    const pwInput = document.getElementById('rigPasswordInput');
    if (rig && rig.is_self) {
        pwInput.value = '';
        pwInput.disabled = true;
        document.getElementById('rigPasswordHelp').textContent = 'This is the local rig. Its dashboard password is managed with the Password button in the header.';
    } else if (rig) {
        pwInput.value = '********';
        pwInput.disabled = false;
        document.getElementById('rigPasswordHelp').textContent = 'Leave masked (********) to keep the current stored password, or type a new one.';
    } else {
        pwInput.value = '';
        pwInput.disabled = false;
        document.getElementById('rigPasswordHelp').textContent = 'Web panel password of that rig (other rigs use it to call its API).';
    }

    document.getElementById('rigModalDeleteBtn').classList.toggle('d-none', !rig || !!rig.is_self);
    document.getElementById('rigModalTestResults').innerHTML = '';
    renderRigModalAccesses(rig);
    new bootstrap.Modal(document.getElementById('rigModal')).show();
}

function renderRigModalAccesses(rig) {
    const list = document.getElementById('rigModalAccessList');
    const accesses = rig ? rig.accesses : [];
    if (!accesses.length) {
        list.innerHTML = '<div class="text-center text-muted small py-3">No SSH accesses configured for this rig yet.</div>';
        return;
    }
    let html = '<div class="list-group list-group-flush">';
    accesses.forEach(a => {
        const route = a.type === 'jump'
            ? escapeHtml(a.user + '@' + a.host + ':' + a.port) + ' <i class="bi bi-arrow-right"></i> jump ' + escapeHtml(jumpNameById(a.jump_id) || a.jump_host || '?')
            : escapeHtml(a.user + '@' + a.host + ':' + a.port);
        const auth = a.auth === 'key' ? '<i class="bi bi-file-earmark-key"></i> key' : '<i class="bi bi-shield-lock"></i> password';
        html += `
            <div class="list-group-item bg-transparent d-flex justify-content-between align-items-center py-2 px-2 flex-wrap gap-2">
                <div>
                    <span class="fw-semibold small">${escapeHtml(a.name)}</span>
                    <span class="badge bg-secondary-subtle text-secondary-emphasis ms-1">${a.type === 'jump' ? 'JUMP' : 'DIRECT'}</span>
                    <div class="small text-muted font-monospace">${route}</div>
                </div>
                <div class="d-flex gap-2">
                    <span class="small text-muted">${auth}</span>
                    <button class="btn btn-xs btn-outline-primary py-0 px-2" onclick="openAccessModal('${rig ? rig.id : ''}', '${a.id}')" title="Edit access"><i class="bi bi-pencil"></i></button>
                    <button class="btn btn-xs btn-outline-danger py-0 px-2" onclick="deleteAccess('${rig ? rig.id : ''}', '${a.id}')" title="Delete access"><i class="bi bi-trash"></i></button>
                </div>
            </div>`;
    });
    html += '</div>';
    document.getElementById('rigModalAccessList').innerHTML = html;
}

window.openRigModal = openRigModal;

window.saveRigModal = async function() {
    const name = document.getElementById('rigNameInput').value.trim();
    const password = document.getElementById('rigPasswordInput').value.trim();
    const hostLabel = document.getElementById('rigHostLabelInput').value.trim();

    if (!name) { showToast('Please enter a rig name.', false); return; }
    if (editingRigId && !isSelfRig(editingRigId) && password && password !== '********' && password.length < 4) {
        showToast('Dashboard password must be at least 4 characters.', false);
        return;
    }
    if (!editingRigId && !password) {
        showToast('Enter the dashboard password of the remote rig.', false);
        return;
    }

    const payload = { name: name, host_label: hostLabel };
    if (editingRigId) payload.id = editingRigId;
    if (password && password !== '********') payload.password = password;

    try {
        const response = await fetch('/api/cluster/rig', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (response.ok && data.success) {
            showToast(data.message, true);
            bootstrap.Modal.getInstance(document.getElementById('rigModal')).hide();
            loadClusterData(true);
            loadAccessList();
        } else {
            showToast(data.message || 'Failed to save rig.', false);
        }
    } catch (e) {
        showToast('Network error saving rig.', false);
    }
};
document.getElementById('rigModalSaveBtn').addEventListener('click', saveRigModal);
document.getElementById('rigModalAddAccessBtn').addEventListener('click', () => openAccessModal(editingRigId, null));

document.getElementById('rigModalDeleteBtn').addEventListener('click', function() {
    if (!editingRigId) return;
    const name = getRigName(editingRigId);
    if (confirm('Remove rig "' + name + '" from the cluster? The rig itself keeps running untouched.')) {
        deleteRig(editingRigId);
        bootstrap.Modal.getInstance(document.getElementById('rigModal')).hide();
    }
});

window.testRigAccesses = async function(rigId) {
    const resultsEl = document.getElementById('rigModalTestResults');
    resultsEl.innerHTML = '<span class="text-muted"><i class="bi bi-arrow-repeat spin-animation"></i> Testing accesses...</span>';
    try {
        const response = await fetch('/api/cluster/rig/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: rigId })
        });
        const data = await response.json();
        if (response.ok && data.success) {
            let html = '';
            (data.results || []).forEach(r => {
                html += '<div class="' + (r.ok ? 'text-success' : 'text-danger') + '">' +
                        '<i class="bi ' + (r.ok ? 'bi-check-circle-fill' : 'bi-x-circle-fill') + '"></i> ' +
                        escapeHtml(r.name) + ': ' + escapeHtml(r.detail) + '</div>';
            });
            html += '<div class="' + (data.api_ok ? 'text-success' : 'text-warning') + '">' +
                    '<i class="bi ' + (data.api_ok ? 'bi-check-circle-fill' : 'bi-x-circle-fill') + '"></i> ' +
                    escapeHtml(data.api_detail || '') + '</div>';
            resultsEl.innerHTML = html || '<span class="text-warning">No accesses configured for this rig.</span>';
        } else {
            resultsEl.innerHTML = '<span class="text-danger">' + escapeHtml(data.message || 'Test failed.') + '</span>';
        }
    } catch (e) {
        resultsEl.innerHTML = '<span class="text-danger">Network error during test.</span>';
    }
};
document.getElementById('rigModalTestBtn').addEventListener('click', () => {
    if (editingRigId) {
        testRigAccesses(editingRigId);
    } else {
        document.getElementById('rigModalTestResults').innerHTML =
            '<span class="text-warning">Save the rig first, then test its accesses.</span>';
    }
});

window.deleteRig = async function(rigId) {
    if (!confirm('Remove this rig from the cluster?')) return;
    try {
        const response = await fetch('/api/cluster/rig/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: rigId })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Removed.' : 'Failed to remove rig.'), !!data.success);
        if (data.success) {
            if (currentRigId === rigId) switchRig('self');
            loadClusterData(true);
            loadAccessList();
        }
    } catch (e) {
        showToast('Network error removing rig.', false);
    }
};

function isSelfRig(rigId) {
    return !rigId || (clusterData && clusterData.self_id === rigId);
}

// ---------------- SSH accesses page ----------------

async function loadAccessList(parts) {
    // parts: {jumps: bool, routes: bool} — which tables to re-render.
    // Default (no parts) re-renders both: full reload for tab entry/saves.
    const wantJumps = !parts || parts.jumps || (!parts.jumps && !parts.routes);
    const wantRoutes = !parts || parts.routes || (!parts.jumps && !parts.routes);
    try {
        const response = await fetch('/api/cluster/rigs');
        if (response.status === 401) {
            showLoginOverlay();
            return;
        }
        const data = await response.json();
        if (response.ok && data.success) {
            clusterData = data;
            document.getElementById('sshpassWarning').classList.toggle('d-none', !!data.sshpass_available);
            if (wantJumps) renderJumpsTable();
            if (wantRoutes) renderAccessRoutes();
        }
    } catch (e) {
        console.error('Failed to load accesses:', e);
    }
}

// Each SSH card refreshes only its own table: renderJumpsTable() for the
// Jump Servers card, renderAccessRoutes() for the Access Routes card.
// renderAccesses() re-renders both (used by full reloads: tab entry, saves).
function renderJumpsTable() {
    const jumpBody = document.getElementById('jumpTableBody');
    if (!clusterData) return;
    // Fresh data -> dots back to gray "not checked" until re-tested
    jumpTestResults = {};
    const jumps = clusterData.jump_hosts || [];
    if (!jumps.length) {
        jumpBody.innerHTML = '<tr><td colspan="6" class="text-center text-muted small py-3">No jump servers yet. Add one and reuse it for any rig.</td></tr>';
    } else {
        jumpBody.innerHTML = jumps.map(j => {
            const auth = j.auth === 'key' ? '<i class="bi bi-file-earmark-key"></i> key' : '<i class="bi bi-shield-lock"></i> password';
            const dotState = jumpTestResults[j.id];
            const dotCls = dotState === undefined ? '' : (dotState === 'unknown' ? 'conn-dot-unknown' : (dotState ? 'conn-dot-ok' : 'conn-dot-fail'));
            const dotTitle = dotState === undefined ? 'Not checked yet'
                : (dotState === 'unknown' ? 'Client-side jump: unreachable from this rig (works from devices that can reach it, e.g. the Mac)'
                : (dotState ? 'Connection OK' : 'Connection failed'));
            return '<tr>' +
                '<td class="small text-muted"><i class="bi bi-router-fill text-info me-1"></i>All rigs</td>' +
                '<td class="fw-semibold">' + escapeHtml(j.name) + '</td>' +
                '<td><span class="badge bg-warning-glow text-warning">JUMP</span></td>' +
                '<td class="font-monospace small">' + escapeHtml(j.user + '@' + j.host + ':' + j.port) + '</td>' +
                '<td class="small text-muted">' + auth + '</td>' +
                '<td class="text-end"><div class="btn-group btn-group-sm align-items-center">' +
                '<span class="conn-dot ' + dotCls + '" id="jump-dot_' + j.id + '" title="' + dotTitle + '"></span>' +
                '<button class="btn btn-outline-info" title="Test connection" onclick="testJump(\'' + j.id + '\', this)"><i class="bi bi-plug"></i></button>' +
                '<button class="btn btn-outline-primary" title="Edit" onclick="openJumpModal(\'' + j.id + '\')"><i class="bi bi-pencil"></i></button>' +
                '<button class="btn btn-outline-danger" title="Delete" onclick="deleteJump(\'' + j.id + '\')"><i class="bi bi-trash"></i></button>' +
                '</div></td></tr>';
        }).join('');
    }
}

function renderAccessRoutes() {
    const body = document.getElementById('accessesTableBody');
    if (!clusterData || !clusterData.rigs) return;
    // Fresh data -> dots back to gray "not checked" until re-tested
    accessTestResults = {};
    const rows = [];
    clusterData.rigs.slice().sort(naturalRigCompare).forEach(rig => {
        const rigLabel = escapeHtml(rig.name || rig.id) +
            (rig.is_self ? ' <span class="badge bg-secondary-subtle text-secondary-emphasis ms-1 small">this rig</span>' : '');
        if (!rig.accesses.length) {
            rows.push('<tr class="access-group-start"><td class="fw-semibold align-middle">' + rigLabel + '</td>' +
                '<td colspan="5" class="text-muted small">No accesses</td></tr>');
            return;
        }
        rig.accesses.forEach((a, idx) => {
            const jumpName = a.jump_id ? jumpNameById(a.jump_id) : (a.jump_host || '');
            const route = escapeHtml(a.user + '@' + a.host + ':' + a.port) +
                (a.type === 'jump' ? ' <i class="bi bi-arrow-right-short"></i> <span class="text-info">' + escapeHtml(jumpName || '?') + '</span>' : '');
            const auth = a.auth === 'key' ? '<i class="bi bi-file-earmark-key"></i> key' : '<i class="bi bi-shield-lock"></i> password';
            const dotState = accessTestResults[a.id];
            const dotCls = dotState === undefined ? '' : (dotState === 'unknown' ? 'conn-dot-unknown' : (dotState ? 'conn-dot-ok' : 'conn-dot-fail'));
            const dotTitle = dotState === undefined ? 'Not checked yet'
                : (dotState === 'unknown' ? 'Client-side route: the jump host is unreachable from this rig (works from devices that can reach it, e.g. the Mac)'
                : (dotState ? 'Connection OK' : 'Connection failed'));
            rows.push('<tr' + (idx === 0 ? ' class="access-group-start"' : '') + '>' +
                (idx === 0 ? '<td rowspan="' + rig.accesses.length + '" class="fw-semibold align-middle">' + rigLabel + '</td>' : '') +
                '<td class="fw-semibold">' + escapeHtml(a.name) + '</td>' +
                '<td><span class="badge ' + (a.type === 'jump' ? 'bg-warning-glow text-warning' : 'bg-accent-glow text-primary') + '">' + (a.type === 'jump' ? 'JUMP' : 'DIRECT') + '</span></td>' +
                '<td class="font-monospace small">' + route + '</td>' +
                '<td class="small text-muted">' + auth + '</td>' +
                '<td class="text-end">' +
                '<div class="btn-group btn-group-sm align-items-center">' +
                '<span class="conn-dot ' + dotCls + '" id="acc-dot_' + a.id + '" title="' + dotTitle + '"></span>' +
                '<button class="btn btn-outline-info" title="Test connection" onclick="testAccess(\'' + rig.id + '\', \'' + a.id + '\', this)"><i class="bi bi-plug"></i></button>' +
                '<button class="btn btn-outline-primary" title="Edit" onclick="openAccessModal(\'' + rig.id + '\', \'' + a.id + '\')"><i class="bi bi-pencil"></i></button>' +
                '<button class="btn btn-outline-danger" title="Delete" onclick="deleteAccess(\'' + rig.id + '\', \'' + a.id + '\')"><i class="bi bi-trash"></i></button>' +
                '</div></td></tr>');
        });
    });

    if (!rows.length) {
        body.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">No SSH accesses configured yet. Click "Add Access" to create one.</td></tr>';
    } else {
        body.innerHTML = rows.join('');
    }
}

function renderAccesses() {
    if (!clusterData || !clusterData.rigs) return;
    renderJumpsTable();
    renderAccessRoutes();
}

function jumpNameById(jumpId) {
    const j = (clusterData && clusterData.jump_hosts || []).find(x => x.id === jumpId);
    return j ? j.name : '';
}

// Connection status dots (green/red) shown per row on the SSH accesses tab
let accessTestResults = {};
let jumpTestResults = {};

function setConnDotState(dotId, state, title) {
    // state: 'ok' | 'fail' | 'unknown' (amber: client-side route, jump unreachable from this rig)
    const dot = document.getElementById(dotId);
    if (!dot) return;
    const cls = state === 'ok' ? 'conn-dot-ok' : (state === 'unknown' ? 'conn-dot-unknown' : 'conn-dot-fail');
    dot.className = 'conn-dot ' + cls;
    dot.title = title || (state === 'ok' ? 'Connection OK'
        : state === 'unknown' ? 'Client-side route: the jump host is unreachable from this rig (works from devices that can reach it, e.g. the Mac)'
        : 'Connection failed');
}

function paintConnDot(dotId, ok) {
    setConnDotState(dotId, ok ? 'ok' : 'fail');
}

window.checkAllAccesses = async function(btn) {
    const items = [];
    (clusterData && clusterData.rigs || []).forEach(r => (r.accesses || []).forEach(a => items.push({ rigId: r.id, access: a })));
    if (!items.length) { showToast('No SSH accesses to check.', false); return; }
    btn.disabled = true;
    const orig = btn.innerHTML;
    btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Checking...';
    let okCount = 0, unknownCount = 0;
    for (const item of items) {
        const dotId = 'acc-dot_' + item.access.id;
        const dot = document.getElementById(dotId);
        if (dot) dot.className = 'conn-dot conn-dot-warn';
        let state = 'fail';
        try {
            const response = await fetch('/api/cluster/access/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify({ rig_id: item.rigId, access: item.access })
            });
            const data = await response.json();
            state = data.jump_unreachable ? 'unknown' : (data.success ? 'ok' : 'fail');
        } catch (e) { state = 'fail'; }
        accessTestResults[item.access.id] = state === 'unknown' ? 'unknown' : (state === 'ok');
        if (state === 'ok') okCount += 1;
        if (state === 'unknown') unknownCount += 1;
        setConnDotState(dotId, state);
    }
    btn.disabled = false;
    btn.innerHTML = orig;
    const failed = items.length - okCount - unknownCount;
    showToast('Checked ' + items.length + ' access(es): ' + okCount + ' OK, ' +
        unknownCount + ' client-side, ' + failed + ' failed.', failed === 0, okCount < items.length);
};

window.checkAllJumps = async function(btn) {
    const jumps = (clusterData && clusterData.jump_hosts) || [];
    if (!jumps.length) { showToast('No jump servers to check.', false); return; }
    btn.disabled = true;
    const orig = btn.innerHTML;
    btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Checking...';
    let okCount = 0, unknownCount = 0;
    for (const j of jumps) {
        const dotId = 'jump-dot_' + j.id;
        const dot = document.getElementById(dotId);
        if (dot) dot.className = 'conn-dot conn-dot-warn';
        let state = 'fail';
        try {
            const response = await fetch('/api/cluster/jump/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify({ jump: { id: j.id } })
            });
            const data = await response.json();
            state = data.jump_unreachable ? 'unknown' : (data.success ? 'ok' : 'fail');
        } catch (e) { state = 'fail'; }
        jumpTestResults[j.id] = state === 'unknown' ? 'unknown' : (state === 'ok');
        if (state === 'ok') okCount += 1;
        if (state === 'unknown') unknownCount += 1;
        setConnDotState(dotId, state);
    }
    btn.disabled = false;
    btn.innerHTML = orig;
    const failed = jumps.length - okCount - unknownCount;
    showToast('Checked ' + jumps.length + ' jump server(s): ' + okCount + ' OK, ' +
        unknownCount + ' client-side, ' + failed + ' failed.', failed === 0, okCount < jumps.length);
};

window.testAccess = async function(rigId, accessId, btn) {
    const rig = clusterData.rigs.find(r => r.id === rigId);
    const access = rig ? rig.accesses.find(a => a.id === accessId) : null;
    if (!access) return;
    if (btn) btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i>';
    const dot = document.getElementById('acc-dot_' + accessId);
    if (dot) { dot.className = 'conn-dot conn-dot-warn'; dot.title = 'Checking...'; }
    try {
        const response = await fetch('/api/cluster/access/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ rig_id: rigId, access: access })
        });
        const data = await response.json();
        if (data.jump_unreachable) {
            accessTestResults[accessId] = 'unknown';
            setConnDotState('acc-dot_' + accessId, 'unknown');
            showToast(data.message, false, true);
        } else {
            accessTestResults[accessId] = !!data.success;
            paintConnDot('acc-dot_' + accessId, !!data.success);
            showToast(data.message || (data.success ? 'OK' : 'Test failed'), !!data.success);
        }
    } catch (e) {
        accessTestResults[accessId] = false;
        paintConnDot('acc-dot_' + accessId, false);
        showToast('Network error testing access.', false);
    } finally {
        if (btn) btn.innerHTML = '<i class="bi bi-plug"></i>';
    }
};

window.testJump = async function(jumpId, btn) {
    const jump = ((clusterData && clusterData.jump_hosts) || []).find(j => j.id === jumpId);
    if (!jump) return;
    if (btn) btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i>';
    const dot = document.getElementById('jump-dot_' + jumpId);
    if (dot) { dot.className = 'conn-dot conn-dot-warn'; dot.title = 'Checking...'; }
    try {
        const response = await fetch('/api/cluster/jump/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ jump: { id: jumpId } })
        });
        const data = await response.json();
        if (data.jump_unreachable) {
            jumpTestResults[jumpId] = 'unknown';
            setConnDotState('jump-dot_' + jumpId, 'unknown',
                'Jump host is unreachable from this rig - it serves clients that can reach it directly (e.g. the Mac)');
            showToast(data.message, false, true);
        } else {
            jumpTestResults[jumpId] = !!data.success;
            paintConnDot('jump-dot_' + jumpId, !!data.success);
            showToast(data.message || (data.success ? 'OK' : 'Test failed'), !!data.success);
        }
    } catch (e) {
        jumpTestResults[jumpId] = false;
        paintConnDot('jump-dot_' + jumpId, false);
        showToast('Network error testing jump server.', false);
    } finally {
        if (btn) btn.innerHTML = '<i class="bi bi-plug"></i>';
    }
};

// ---------------- Access modal ----------------

function openAccessModal(rigId, accessId) {
    editingAccess = { rigId: rigId, accessId: accessId };
    const rigSelect = document.getElementById('accessRigSelect');
    // When creating a new access, allow creating a brand-new rig inline
    const rigOptions = (clusterData && clusterData.rigs ? clusterData.rigs : [])
        .map(r => '<option value="' + r.id + '">' + escapeHtml(r.name || r.id) + '</option>').join('');
    rigSelect.innerHTML = (accessId ? '' : '<option value="__new__">+ New rig</option>') + rigOptions;

    const access = (rigId && accessId && clusterData)
        ? (clusterData.rigs.find(r => r.id === rigId) || { accesses: [] }).accesses.find(a => a.id === accessId)
        : null;

    document.getElementById('accessModalTitle').textContent = access ? 'Edit SSH Access' : 'Add SSH Access';
    document.getElementById('accessNameInput').value = access ? access.name : '';
    document.getElementById('accessHostInput').value = access ? access.host : '';
    document.getElementById('accessPortInput').value = access ? access.port : 22;
    document.getElementById('accessUserInput').value = access ? access.user : '';
    document.getElementById('accessTypeSelect').value = access ? access.type : 'direct';
    document.getElementById('accessAuthSelect').value = access ? access.auth : 'password';
    document.getElementById('accessPasswordInput').value = access && access.auth === 'password' ? (access.password || '********') : '';
    document.getElementById('accessKeyPathInput').value = access && access.key_path ? access.key_path : '';

    // Jump server dropdown from the shared library
    const jumpSelect = document.getElementById('accessJumpSelect');
    const jumps = clusterData && clusterData.jump_hosts ? clusterData.jump_hosts : [];
    jumpSelect.innerHTML = jumps.length
        ? jumps.map(j => '<option value="' + j.id + '">' + escapeHtml(j.name + ' (' + j.host + ')') + '</option>').join('')
        : '<option value="">No jump servers - add one first</option>';
    if (access && access.jump_id) jumpSelect.value = access.jump_id;

    if (rigId && access) rigSelect.value = rigId;
    else if (!accessId) rigSelect.value = (clusterData && clusterData.rigs && clusterData.rigs.length) ? clusterData.rigs[0].id : '__new__';
    document.getElementById('accessNewRigName').value = '';
    document.getElementById('accessNewRigPassword').value = '';
    toggleAccessModalFields();
    document.getElementById('accessTestResult').textContent = '';
    new bootstrap.Modal(document.getElementById('accessModal')).show();
}

window.openAccessModal = openAccessModal;

function toggleAccessModalFields() {
    const type = document.getElementById('accessTypeSelect').value;
    const auth = document.getElementById('accessAuthSelect').value;
    const isNewRig = document.getElementById('accessRigSelect').value === '__new__';
    document.getElementById('jumpSettingsBlock').classList.toggle('d-none', type !== 'jump');
    document.getElementById('accessPasswordBlock').classList.toggle('d-none', auth !== 'password');
    document.getElementById('accessKeyBlock').classList.toggle('d-none', auth !== 'key');
    document.getElementById('accessNewRigBlock').classList.toggle('d-none', !isNewRig);
}

document.getElementById('accessTypeSelect').addEventListener('change', toggleAccessModalFields);
document.getElementById('accessAuthSelect').addEventListener('change', toggleAccessModalFields);
document.getElementById('accessRigSelect').addEventListener('change', toggleAccessModalFields);

function collectAccessPayload() {
    const type = document.getElementById('accessTypeSelect').value;
    const payload = {
        id: editingAccess && editingAccess.accessId ? editingAccess.accessId : '',
        name: document.getElementById('accessNameInput').value.trim(),
        type: type,
        host: document.getElementById('accessHostInput').value.trim(),
        port: parseInt(document.getElementById('accessPortInput').value, 10) || 22,
        user: document.getElementById('accessUserInput').value.trim(),
        auth: document.getElementById('accessAuthSelect').value,
        password: document.getElementById('accessPasswordInput').value,
        key_path: document.getElementById('accessKeyPathInput').value.trim()
    };
    if (type === 'jump') {
        payload.jump_id = document.getElementById('accessJumpSelect').value;
    }
    return payload;
}

window.saveAccessModal = async function() {
    let rigId = document.getElementById('accessRigSelect').value;
    // Create a brand-new rig first when "+ New rig" is selected
    if (rigId === '__new__') {
        const newName = document.getElementById('accessNewRigName').value.trim();
        const newPw = document.getElementById('accessNewRigPassword').value.trim();
        if (!newName) { showToast('Enter the new rig name.', false); return; }
        if (newPw.length < 4) { showToast('New rig dashboard password must be at least 4 characters.', false); return; }
        try {
            const rigRes = await fetch('/api/cluster/rig', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify({ name: newName, password: newPw, host_label: '' })
            });
            const rigData = await rigRes.json();
            if (!(rigRes.ok && rigData.success)) {
                showToast(rigData.message || 'Failed to create the rig.', false);
                return;
            }
            rigId = rigData.rig_id;
            showToast('Rig "' + newName + '" created.', true);
        } catch (e) {
            showToast('Network error creating the rig.', false);
            return;
        }
    }
    const payload = collectAccessPayload();
    try {
        const response = await fetch('/api/cluster/access', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ rig_id: rigId, access: payload })
        });
        const data = await response.json();
        if (response.ok && data.success) {
            showToast(data.message, true);
            bootstrap.Modal.getInstance(document.getElementById('accessModal')).hide();
            loadClusterData(true).then(() => {
                if (editingRigId) renderRigModalAccesses(clusterData ? clusterData.rigs.find(r => r.id === editingRigId) : null);
            });
            loadAccessList();
        } else {
            showToast(data.message || 'Failed to save SSH access.', false);
        }
    } catch (e) {
        showToast('Network error saving SSH access.', false);
    }
};
document.getElementById('accessSaveBtn').addEventListener('click', saveAccessModal);

document.getElementById('accessTestBtn').addEventListener('click', async function() {
    const btn = this;
    const resultEl = document.getElementById('accessTestResult');
    btn.disabled = true;
    btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Testing...';
    resultEl.textContent = '';
    try {
        const response = await fetch('/api/cluster/access/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ rig_id: document.getElementById('accessRigSelect').value, access: collectAccessPayload() })
        });
        const data = await response.json();
        resultEl.innerHTML = '<span class="' + (data.success ? 'text-success' : 'text-danger') + '">' +
            escapeHtml(data.message || (data.success ? 'Connection OK' : 'Connection failed')) + '</span>';
    } catch (e) {
        resultEl.innerHTML = '<span class="text-danger">Network error.</span>';
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-plug"></i> Test Connection';
    }
});

window.deleteAccess = async function(rigId, accessId) {
    if (!confirm('Delete this SSH access?')) return;
    try {
        const response = await fetch('/api/cluster/access/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ rig_id: rigId, access_id: accessId })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Deleted.' : 'Failed to delete access.'), !!data.success);
        if (data.success) {
            loadClusterData(true).then(() => {
                if (editingRigId) renderRigModalAccesses(clusterData ? clusterData.rigs.find(r => r.id === editingRigId) : null);
            });
            loadAccessList();
        }
    } catch (e) {
        showToast('Network error deleting access.', false);
    }
};

// ---------------- Jump server modal ----------------

function openJumpModal(jumpId) {
    editingJumpId = jumpId || null;
    const jump = jumpId && clusterData && clusterData.jump_hosts
        ? clusterData.jump_hosts.find(j => j.id === jumpId) : null;
    document.getElementById('jumpModalTitle').textContent = jump ? 'Edit Jump Server' : 'Add Jump Server';
    document.getElementById('jumpNameInput').value = jump ? jump.name : '';
    document.getElementById('jumpServerHostInput').value = jump ? jump.host : '';
    document.getElementById('jumpServerPortInput').value = jump ? jump.port : 22;
    document.getElementById('jumpServerUserInput').value = jump ? jump.user : '';
    document.getElementById('jumpServerAuthSelect').value = jump ? jump.auth : 'password';
    document.getElementById('jumpServerPasswordInput').value = jump && jump.auth === 'password' ? (jump.password || '********') : '';
    document.getElementById('jumpServerKeyPathInput').value = jump && jump.key_path ? jump.key_path : '';
    document.getElementById('jumpServerPasswordBlock').classList.toggle('d-none', document.getElementById('jumpServerAuthSelect').value !== 'password');
    document.getElementById('jumpServerKeyBlock').classList.toggle('d-none', document.getElementById('jumpServerAuthSelect').value !== 'key');
    new bootstrap.Modal(document.getElementById('jumpModal')).show();
}
window.openJumpModal = openJumpModal;

async function saveJumpModal() {
    const payload = {
        jump: {
            id: editingJumpId || '',
            name: document.getElementById('jumpNameInput').value.trim(),
            host: document.getElementById('jumpServerHostInput').value.trim(),
            port: parseInt(document.getElementById('jumpServerPortInput').value, 10) || 22,
            user: document.getElementById('jumpServerUserInput').value.trim(),
            auth: document.getElementById('jumpServerAuthSelect').value,
            password: document.getElementById('jumpServerPasswordInput').value,
            key_path: document.getElementById('jumpServerKeyPathInput').value.trim()
        }
    };
    try {
        const response = await fetch('/api/cluster/jump', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (response.ok && data.success) {
            showToast(data.message, true);
            bootstrap.Modal.getInstance(document.getElementById('jumpModal')).hide();
            loadClusterData(true);
            loadAccessList();
        } else {
            showToast(data.message || 'Failed to save jump server.', false);
        }
    } catch (e) {
        showToast('Network error saving jump server.', false);
    }
}

window.deleteJump = async function(jumpId) {
    if (!confirm('Delete this jump server? Accesses referencing it will fall back to stored settings.')) return;
    try {
        const response = await fetch('/api/cluster/jump/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ jump_id: jumpId })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Deleted.' : 'Failed to delete jump server.'), !!data.success);
        if (data.success) {
            loadClusterData(true);
            loadAccessList();
        }
    } catch (e) {
        showToast('Network error deleting jump server.', false);
    }
};

// ---------------- Cluster CSV import ----------------

let clusterImportJobId = null;
let clusterImportTimer = null;
let clusterImportParseTimer = null;

function clusterImportOpen() {
    const modalEl = document.getElementById('clusterImportModal');
    document.getElementById('clusterImportText').value = '';
    document.getElementById('clusterImportErrors').innerHTML = '';
    document.getElementById('clusterImportPreview').innerHTML = '';
    document.getElementById('clusterImportEdit').classList.remove('d-none');
    document.getElementById('clusterImportProgress').classList.add('d-none');
    document.getElementById('clusterImportSummary').innerHTML = '';
    const applyBtn = document.getElementById('clusterImportApplyBtn');
    applyBtn.disabled = true;
    applyBtn.innerHTML = '<i class="bi bi-cloud-arrow-down"></i> Apply';
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
    setTimeout(() => document.getElementById('clusterImportText').focus(), 300);
}

function clusterImportScheduleParse() {
    clearTimeout(clusterImportParseTimer);
    clusterImportParseTimer = setTimeout(clusterImportParse, 400);
}

async function clusterImportParse() {
    const text = document.getElementById('clusterImportText').value;
    const errorsEl = document.getElementById('clusterImportErrors');
    const previewEl = document.getElementById('clusterImportPreview');
    const applyBtn = document.getElementById('clusterImportApplyBtn');
    if (!text.trim()) {
        errorsEl.innerHTML = '';
        previewEl.innerHTML = '';
        applyBtn.disabled = true;
        return;
    }
    let data;
    try {
        const response = await fetch('/api/cluster/import/parse', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ text: text })
        });
        data = await response.json();
    } catch (e) {
        errorsEl.innerHTML = '<div class="alert alert-danger small py-2 px-3 mb-0">Network error while validating input.</div>';
        previewEl.innerHTML = '';
        applyBtn.disabled = true;
        return;
    }
    const errors = (data && data.errors) || [];
    if (errors.length) {
        errorsEl.innerHTML =
            '<div class="alert alert-danger small py-2 px-3 mb-2"><i class="bi bi-exclamation-triangle-fill me-1"></i>' +
            errors.length + ' problem' + (errors.length === 1 ? '' : 's') + ' — fix the highlighted lines. Apply is disabled.</div>' +
            errors.map(e =>
                '<div class="small text-danger mb-1"><span class="badge bg-danger-subtle text-danger me-1">line ' +
                escapeHtml(String(e.line)) + '</span> ' + escapeHtml(e.message) + '</div>').join('');
    } else {
        errorsEl.innerHTML = '<div class="alert alert-success small py-2 px-3 mb-0"><i class="bi bi-check-circle-fill me-1"></i>' +
            'Input is valid. Review the plan below and click Apply.</div>';
    }
    const nodes = (data && data.nodes) || [];
    const jumps = (data && data.jumps) || [];
    const matchBadge = {
        'new': '<span class="badge bg-success-subtle text-success">new</span>',
        'merge': '<span class="badge bg-info-subtle text-info">merge into existing</span>',
        'self': '<span class="badge bg-warning-subtle text-warning">this rig</span>'
    };
    previewEl.innerHTML =
        (jumps.length ? '<div class="small text-muted mb-1">Jump servers: ' +
            jumps.map(j => '<code>' + escapeHtml(j.host + ':' + j.port + ' (' + j.user + ')') + '</code>').join(', ') + '</div>' : '') +
        (nodes.length ? '<div class="table-responsive"><table class="table table-sm table-borderless align-middle mb-0" style="font-size: 0.85rem;">' +
            '<thead><tr class="text-muted border-bottom border-secondary-subtle">' +
            '<th>Node</th><th>Routes</th><th>Status</th></tr></thead><tbody>' +
            nodes.map(n => {
                const routes = (n.accesses || []).map(a =>
                    '<div class="font-monospace">' + escapeHtml(a.host + ':' + a.port + ' (' + a.user + ')') +
                    (a.jump ? ' <span class="text-info">via ' + escapeHtml(a.jump) + '</span>'
                            : ' <span class="text-muted">direct</span>') + '</div>').join('');
                return '<tr><td class="fw-semibold">' + escapeHtml(n.name) + '</td>' +
                    '<td>' + routes + '</td><td>' + (matchBadge[n.match] || escapeHtml(n.match || '')) + '</td></tr>';
            }).join('') + '</tbody></table></div>' : '');
    applyBtn.disabled = !!(errors.length || !nodes.length);
}

async function clusterImportStart() {
    const text = document.getElementById('clusterImportText').value;
    const applyBtn = document.getElementById('clusterImportApplyBtn');
    applyBtn.disabled = true;
    applyBtn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Starting...';
    let data;
    try {
        const response = await fetch('/api/cluster/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ text: text })
        });
        data = await response.json();
    } catch (e) {
        showToast('Network error while starting the import.', false);
        applyBtn.disabled = false;
        applyBtn.innerHTML = '<i class="bi bi-cloud-arrow-down"></i> Apply';
        return;
    }
    if (!data || !data.success || !data.job_id) {
        const errors = (data && data.errors) || [{ line: 0, message: data && data.message || 'Failed to start import.' }];
        document.getElementById('clusterImportErrors').innerHTML = errors.map(e =>
            '<div class="small text-danger mb-1"><span class="badge bg-danger-subtle text-danger me-1">line ' +
            escapeHtml(String(e.line)) + '</span> ' + escapeHtml(e.message) + '</div>').join('');
        applyBtn.disabled = false;
        applyBtn.innerHTML = '<i class="bi bi-cloud-arrow-down"></i> Apply';
        return;
    }
    clusterImportJobId = data.job_id;
    document.getElementById('clusterImportEdit').classList.add('d-none');
    document.getElementById('clusterImportProgress').classList.remove('d-none');
    const cancelBtn = document.getElementById('clusterImportCancelBtn');
    cancelBtn.classList.remove('d-none');
    const bar = document.getElementById('clusterImportProgressBar');
    bar.classList.add('progress-bar-animated');
    bar.classList.remove('bg-danger');
    bar.style.width = '0%';
    document.getElementById('clusterImportNodes').innerHTML =
        '<div class="text-muted"><i class="bi bi-arrow-repeat spin-animation me-1"></i>Preparing import...</div>';
    clusterImportPoll();
}

async function clusterImportPoll() {
    if (!clusterImportJobId) return;
    let job = null;
    let gone = false;
    try {
        const response = await fetch('/api/cluster/import/status/' + encodeURIComponent(clusterImportJobId));
        if (response.status === 404) {
            gone = true;
        } else {
            const data = await response.json();
            job = data && data.job;
        }
    } catch (e) { /* transient network error - keep polling */ }
    if (gone) {
        clusterImportJobId = null;
        document.getElementById('clusterImportSummary').innerHTML =
            '<span class="text-danger">Import job expired.</span>';
        return;
    }
    if (!job) {
        clusterImportTimer = setTimeout(clusterImportPoll, 1500);
        return;
    }
    const nodesEl = document.getElementById('clusterImportNodes');
    const barEl = document.getElementById('clusterImportProgressBar');
    const summaryEl = document.getElementById('clusterImportSummary');
    const statusBadge = {
        'queued': '<span class="badge bg-secondary-subtle text-secondary">queued</span>',
        'testing': '<span class="badge bg-info-subtle text-info">testing SSH...</span>',
        'installing': '<span class="badge bg-primary-subtle text-primary">installing app...</span>',
        'key': '<span class="badge bg-primary-subtle text-primary">dashboard key...</span>',
        'bootstrapping': '<span class="badge bg-primary-subtle text-primary">linking cluster...</span>',
        'ready': '<span class="badge bg-info-subtle text-info">ready</span>',
        'done': '<span class="badge bg-success-subtle text-success">done</span>',
        'failed': '<span class="badge bg-danger-subtle text-danger">failed</span>',
        'skipped': '<span class="badge bg-secondary-subtle text-secondary">skipped</span>'
    };
    const weights = { queued: 0, testing: 20, installing: 50, key: 70, bootstrapping: 85, ready: 90, done: 100, failed: 100, skipped: 100 };
    const list = (job.nodes || []);
    nodesEl.innerHTML = list.map(n => {
        const routes = (n.accesses || []).map(a => {
            const icon = a.result === 'ok' ? '<i class="bi bi-check-circle-fill text-success"></i>'
                : a.result === 'fail' ? '<i class="bi bi-x-circle-fill text-danger"></i>'
                : '<i class="bi bi-circle text-muted"></i>';
            const err = a.error ? ' <span class="text-danger">' + escapeHtml(a.error) + '</span>' : '';
            return '<div class="font-monospace">' + icon + ' ' + escapeHtml(a.host + ':' + a.port + ' (' + a.user + ')') +
                (a.jump_label && a.jump_label !== 'direct' ? ' <span class="text-info">via ' + escapeHtml(a.jump_label) + '</span>' : '') + err + '</div>';
        }).join('');
        const msg = n.message ? '<div class="text-muted">' + escapeHtml(n.message) + '</div>' : '';
        return '<div class="border-bottom border-secondary-subtle py-1">' +
            '<div class="d-flex justify-content-between align-items-center"><span class="fw-semibold">' +
            escapeHtml(n.name) + '</span>' + (statusBadge[n.status] || escapeHtml(n.status)) + '</div>' +
            routes + msg + '</div>';
    }).join('');
    const doneCount = list.filter(n => ['done', 'failed', 'skipped'].includes(n.status)).length;
    const pct = job.done ? 100 : Math.round(list.reduce((s, n) => s + (weights[n.status] || 0), 0) / Math.max(1, list.length));
    barEl.style.width = pct + '%';
    if (job.done) {
        barEl.classList.remove('progress-bar-animated');
        barEl.classList.toggle('bg-danger', (job.summary || '').indexOf('0 added') === 0 && list.length > 0);
        summaryEl.innerHTML = '<i class="bi bi-clipboard-check me-1"></i>' + escapeHtml(job.summary || 'Finished.') +
            ' <span class="text-muted small">The node list refreshes as the cluster syncs. Re-apply to retry failed nodes.</span>';
        document.getElementById('clusterImportCancelBtn').classList.add('d-none');
        const applyBtn = document.getElementById('clusterImportApplyBtn');
        applyBtn.disabled = false;
        applyBtn.innerHTML = '<i class="bi bi-arrow-clockwise"></i> Apply';
        clusterImportJobId = null;
        loadClusterData(true);
        loadAccessList();
        return;
    }
    clusterImportTimer = setTimeout(clusterImportPoll, 1200);
}

async function clusterImportCancelJob() {
    if (!clusterImportJobId) return;
    try {
        await fetch('/api/cluster/import/cancel/' + encodeURIComponent(clusterImportJobId), {
            method: 'POST',
            headers: { 'X-CSRF-Token': csrfToken }
        });
    } catch (e) { /* ignore */ }
}

// ---------------- Flight sheets & wallets (cloud-style) ----------------

// Bundled HiveOS catalogs (miners with N/A/C platforms, pools per coin, coins)
const CATALOG = { miners: [], minerById: {}, pools: [], coins: [], loaded: false, promise: null };

async function loadCatalog() {
    if (CATALOG.loaded) return CATALOG;
    if (!CATALOG.promise) {
        CATALOG.promise = Promise.all([
            fetch('static/data/hive-miners.json').then(r => r.json()),
            fetch('static/data/hive-pools.json').then(r => r.json()),
            fetch('static/data/hive-coins.json').then(r => r.json())
        ]).then(([m, p, c]) => {
            CATALOG.miners = (m.miners || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
            CATALOG.minerById = {};
            CATALOG.miners.forEach(x => { CATALOG.minerById[x.id] = x; });
            CATALOG.pools = p.pools || [];
            CATALOG.coins = c.coins || [];
            CATALOG.loaded = true;
            fillCoinDatalists();
            rebuildFsItemsContainer();
        }).catch(() => { CATALOG.promise = null; });
    }
    await CATALOG.promise;
    return CATALOG;
}

function fillCoinDatalists() {
    const dl = document.getElementById('walletCoinList');
    if (dl) dl.innerHTML = CATALOG.coins.map(c => '<option value="' + escapeHtml(c) + '"></option>').join('');
}

function minerBadgesHtml(minerId) {
    let m = CATALOG.minerById[minerId];
    if (!m && /_custom$/.test(minerId)) m = CATALOG.minerById[minerId.replace(/_custom$/, '')];
    if (!m) return '';
    let out = '';
    if (m.nvidia) out += '<span class="fs-badge n" title="NVIDIA">N</span>';
    if (m.amd) out += '<span class="fs-badge a" title="AMD">A</span>';
    if (m.cpu) out += '<span class="fs-badge c" title="CPU">C</span>';
    return out;
}

function coinHue(ticker) {
    let h = 0;
    const s = String(ticker || '?');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return h;
}

function coinAvatarHtml(coin, extraCls) {
    const c = String(coin || '').trim().toUpperCase();
    const label = c ? escapeHtml(c.slice(0, 3)) : '—';
    return '<span class="coin-av ' + (extraCls || '') + '" style="--h:' + coinHue(c) + '" title="' + escapeHtml(c || 'no coin') + '">' + label + '</span>';
}

// ---------------- Flight sheet builder (HiveOS worker page style) ----------------

// Hive: the Wallet dropdown lists the wallets from the Wallets page (all of them)
function walletOptionsHtml(selected) {
    const wallets = (window._fsData && window._fsData.wallets) || [];
    const isRef = wallets.some(w => w.id === selected);
    const isCustom = !!selected && !isRef;
    let opts = '<option value=""' + (!selected ? ' selected' : '') + '>Select wallet...</option>';
    opts += wallets.map(w =>
        '<option value="' + escapeHtml(w.id) + '"' + (selected === w.id ? ' selected' : '') + '>' +
        escapeHtml(w.name) + (w.coin ? ' · ' + escapeHtml(w.coin) : '') + '</option>').join('');
    opts += '<option value="__custom__"' + (isCustom ? ' selected' : '') + '>Custom address...</option>';
    return opts;
}

function minerOptionsHtml(selected) {
    const sel = selected || 'none';
    let opts = '<option value="none"' + (sel === 'none' ? ' selected' : '') + '>Select miner...</option>';
    opts += CATALOG.miners.map(m =>
        '<option value="' + escapeHtml(m.id) + '"' + (sel === m.id ? ' selected' : '') + '>' +
        escapeHtml(m.name) + '</option>').join('');
    const known = CATALOG.minerById[sel];
    if (sel && !known && sel !== 'custom' && sel !== 'none') {
        opts = '<option value="' + escapeHtml(sel) + '" selected>' + escapeHtml(sel) + '</option>' + opts;
    }
    opts += '<option value="custom"' + (sel === 'custom' ? ' selected' : '') + '>Custom miner...</option>';
    return opts;
}

// Miner config values live in hidden inputs inside the row; the Setup modal edits them
function builderRowHtml(idx, item) {
    item = item || {};
    const isRef = ((window._fsData && window._fsData.wallets) || []).some(w => w.id === item.wallet);
    const removable = idx > 0;
    const showCustom = !!item.wallet && !isRef;
    const cfgVal = (v, def) => v ? escapeHtml(v) : escapeHtml(def || '');
    return '<div class="fs-item-row' + (removable ? ' has-remove' : '') + '" data-idx="' + idx + '">' +
        (removable ? '<button type="button" class="btn btn-outline-danger btn-sm fs-item-remove" data-action="remove-item" title="Remove this miner item">&times;</button>' : '') +
        '<div class="fs-grid">' +
            '<div class="fs-cell-num"><span class="fs-item-num">' + (idx + 1) + '</span></div>' +
            '<div class="fs-field">' +
                '<label class="fs-flabel">Coin</label>' +
                '<div class="fs-coin-wrap">' +
                    '<span class="coin-av fs-coin-av" style="--h:' + coinHue(item.coin) + '">' + escapeHtml((item.coin || '').slice(0, 3) || '—') + '</span>' +
                    '<input type="text" class="form-control form-control-sm bg-dark-input text-white border-secondary-subtle text-uppercase fs-coin" list="walletCoinList" placeholder="Coin" value="' + escapeHtml(item.coin || '') + '">' +
                '</div>' +
            '</div>' +
            '<div class="fs-field">' +
                '<label class="fs-flabel">Wallet</label>' +
                '<div class="fs-inline">' +
                    '<select class="form-select form-select-sm bg-dark-input text-white border-secondary-subtle fs-wallet">' + walletOptionsHtml(item.wallet) + '</select>' +
                    '<button type="button" class="btn btn-sm btn-outline-primary flex-shrink-0" data-action="wallet-add" title="Add a new wallet to the library">Add</button>' +
                '</div>' +
                '<input type="text" class="form-control form-control-sm bg-dark-input text-white border-secondary-subtle font-monospace mt-1 fs-wallet-custom' + (showCustom ? '' : ' d-none') + '" placeholder="Custom wallet address" value="' + escapeHtml(showCustom ? item.wallet : '') + '">' +
            '</div>' +
            '<div class="fs-field">' +
                '<label class="fs-flabel">Pool</label>' +
                '<input type="text" class="form-control form-control-sm bg-dark-input text-white border-secondary-subtle font-monospace fs-pool" list="fsPoolList" placeholder="pool:port" value="' + escapeHtml(item.pool || '') + '">' +
            '</div>' +
            '<div class="fs-field">' +
                '<label class="fs-flabel">Miner</label>' +
                '<div class="fs-inline">' +
                    '<select class="form-select form-select-sm bg-dark-input text-white border-secondary-subtle fs-miner">' + minerOptionsHtml(item.miner) + '</select>' +
                    '<button type="button" class="btn btn-sm btn-outline-secondary flex-shrink-0" data-action="miner-setup" title="Miner setup">Setup</button>' +
                '</div>' +
            '</div>' +
        '</div>' +
        // hidden miner-config storage edited through the Setup modal
        '<div class="fs-cfg-data d-none">' +
            '<input type="text" class="fs-alt" value="' + cfgVal(item.miner_alt) + '">' +
            '<input type="text" class="fs-url" value="' + cfgVal(item.install_url) + '">' +
            '<input type="text" class="fs-algo" value="' + cfgVal(item.algo) + '">' +
            '<input type="text" class="fs-template" value="' + cfgVal(item.template, '%WAL%.%WORKER_NAME%') + '">' +
            '<input type="text" class="fs-pass" value="' + cfgVal(item.pass, 'x') + '">' +
            '<textarea class="fs-uc">' + escapeHtml(item.user_config || '') + '</textarea>' +
        '</div>' +
        '<div class="fs-cfg-summary small text-muted d-none"></div>' +
    '</div>';
}

function updateFsCfgSummary(row) {
    if (!row) return;
    const el = row.querySelector('.fs-cfg-summary');
    if (!el) return;
    const get = (cls) => { const i = row.querySelector(cls); return i ? i.value.trim() : ''; };
    const miner = row.querySelector('.fs-miner').value;
    const alt = get('.fs-alt'), algo = get('.fs-algo'), url = get('.fs-url'), uc = get('.fs-uc');
    const parts = [];
    if (alt) parts.push(alt);
    if (algo) parts.push(algo);
    let text = '';
    if (miner === 'custom') {
        text = 'Custom config' + (parts.length ? ' — ' + parts.join(' · ') : ' — press Setup to edit');
    } else if (parts.length || url || uc) {
        text = 'Miner config' + (parts.length ? ' — ' + parts.join(' · ') : ' — press Setup to edit');
    }
    if (text) {
        el.innerHTML = '<i class="bi bi-gear-fill me-1"></i>' + escapeHtml(text);
        el.classList.remove('d-none');
    } else {
        el.classList.add('d-none');
    }
}

function rebuildFsItemsContainer() {
    const container = document.getElementById('fsItemsContainer');
    if (!container) return;
    const rows = window._fsBuilderItems || [{}];
    container.innerHTML = rows.map((it, i) => builderRowHtml(i, it)).join('');
    container.querySelectorAll('.fs-item-row').forEach(updateFsCfgSummary);
    updatePoolDatalist('');
}

function builderAddRow(item) {
    const rows = window._fsBuilderItems || (window._fsBuilderItems = [{}]);
    if (rows.length >= 5) { showToast('Up to 5 miner items per flight sheet.', false); return; }
    rows.push(item || {});
    rebuildFsItemsContainer();
    const container = document.getElementById('fsItemsContainer');
    const last = container.lastElementChild;
    if (last) last.querySelector('.fs-coin').focus();
}

function resetFsheetBuilder() {
    window._fsBuilderItems = [{}];
    window._editingFsheetId = null;
    document.getElementById('fsName').value = '';
    document.getElementById('fsCreateBtn').textContent = 'Add';
    rebuildFsItemsContainer();
}

// "Add flight sheet": show the (empty) Hive builder and scroll to it
function openFsBuilder() {
    const form = document.getElementById('saveFsheetForm');
    form.classList.remove('d-none');
    resetFsheetBuilder();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const coin = form.querySelector('.fs-coin');
    if (coin) coin.focus();
}

function closeFsBuilder() {
    document.getElementById('saveFsheetForm').classList.add('d-none');
    resetFsheetBuilder();
}

function updatePoolDatalist(coinFilter) {
    const dl = document.getElementById('fsPoolList');
    if (!dl) return;
    let coin = coinFilter;
    if (typeof coinFilter !== 'string') {
        const active = document.activeElement;
        const row = active && active.classList.contains('fs-pool') ? active.closest('.fs-item-row') : null;
        coin = row ? (row.querySelector('.fs-coin').value.trim().toUpperCase()) : '';
    }
    let pools = CATALOG.pools;
    if (coin) {
        const matched = pools.filter(p => (p.coins || []).some(c => String(c).toUpperCase() === coin));
        if (matched.length) pools = matched;
    }
    dl.innerHTML = pools.slice(0, 400).map(p => '<option value="' + escapeHtml(p.name) + '"></option>').join('');
}

function collectBuilderItems(root) {
    const scope = root || document;
    const items = [];
    scope.querySelectorAll('.fs-item-row').forEach(row => {
        const walletSel = row.querySelector('.fs-wallet').value;
        const wallet = walletSel === '__custom__' ? row.querySelector('.fs-wallet-custom').value.trim() : walletSel;
        const miner = row.querySelector('.fs-miner').value;
        const item = {
            coin: row.querySelector('.fs-coin').value.trim().toUpperCase(),
            wallet: wallet,
            pool: row.querySelector('.fs-pool').value.trim(),
            miner: miner || 'none',
            miner_alt: '', install_url: '', algo: '', user_config: '', template: '', pass: ''
        };
        const cfg = row.querySelector('.fs-cfg-data');
        if (cfg) {
            item.miner_alt = cfg.querySelector('.fs-alt').value.trim().toLowerCase();
            item.install_url = cfg.querySelector('.fs-url').value.trim();
            item.algo = cfg.querySelector('.fs-algo').value.trim().toLowerCase();
            item.user_config = cfg.querySelector('.fs-uc').value.trim();
            const tpl = cfg.querySelector('.fs-template').value.trim();
            const pass = cfg.querySelector('.fs-pass').value.trim();
            item.template = tpl === '%WAL%.%WORKER_NAME%' ? '' : tpl;
            item.pass = pass === 'x' ? '' : pass;
        }
        items.push(item);
    });
    return items;
}

// Hive requires coin / wallet / pool in every miner item
function validateFsItems(items) {
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const n = items.length > 1 ? (' #' + (i + 1)) : '';
        if (!it.coin) return 'Coin is required in miner item' + n + '.';
        if (!it.wallet) return 'Wallet is required in miner item' + n + '.';
        if (!it.pool) return 'Pool is required in miner item' + n + '.';
        if (it.miner === 'none') return 'Select a miner in miner item' + n + '.';
    }
    return '';
}

async function saveFsheetFromBuilder(e) {
    e.preventDefault();
    const items = collectBuilderItems(document.getElementById('fsItemsContainer'));
    if (!items.length) { showToast('Add at least one miner item.', false); return; }
    const name = document.getElementById('fsName').value.trim();
    if (!name) { showToast('Flight sheet name is required.', false); return; }
    const err = validateFsItems(items);
    if (err) { showToast(err, false); return; }
    const payload = {
        fsheet: {
            id: window._editingFsheetId || '',
            name: name,
            coin: items[0].coin,
            items: items
        }
    };
    const submitBtn = document.getElementById('fsCreateBtn');
    submitBtn.disabled = true;
    try {
        const response = await apiFetch('/api/fsheets/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Flight sheet saved.' : 'Failed to save flight sheet.'), !!data.success);
        if (data.success) {
            closeFsBuilder();
            loadFsheets();
        }
    } catch (error) {
        showToast("Network error saving flight sheet.", false);
    } finally {
        submitBtn.disabled = false;
    }
}

// ---- shared per-row behavior (used by the top builder and inline edit panels) ----

function updateFsCoinUi(coinInput) {
    const row = coinInput.closest('.fs-item-row');
    if (!row) return;
    const coin = coinInput.value.trim().toUpperCase();
    const av = row.querySelector('.fs-coin-av');
    if (av) {
        av.style.setProperty('--h', coinHue(coin));
        av.textContent = coin.slice(0, 3) || '—';
    }
    updatePoolDatalist(coin);
}

// Refresh every Wallet dropdown in place (called after the wallet library changes,
// keeping the current selections)
function refreshFsWalletOptions() {
    document.querySelectorAll('.fs-wallet').forEach(sel => {
        const cur = sel.value;
        const isRef = ((window._fsData && window._fsData.wallets) || []).some(w => w.id === cur);
        sel.innerHTML = walletOptionsHtml(cur);
        if (isRef) sel.value = cur;
        const row = sel.closest('.fs-item-row');
        const custom = row && row.querySelector('.fs-wallet-custom');
        if (custom) custom.classList.toggle('d-none', sel.value !== '__custom__');
    });
}

function onFsRowChange(e) {
    const row = e.target.closest('.fs-item-row');
    if (!row) return;
    if (e.target.classList.contains('fs-wallet')) {
        const custom = row.querySelector('.fs-wallet-custom');
        if (custom) custom.classList.toggle('d-none', e.target.value !== '__custom__');
    } else if (e.target.classList.contains('fs-miner')) {
        updateFsCfgSummary(row);
    }
}

function onFsRowInput(e) {
    if (e.target.classList && e.target.classList.contains('fs-coin')) updateFsCoinUi(e.target);
}

// Miner Setup modal (Hive custom config form) — edits the hidden cfg inputs of a row
let _fsMinerCfgRow = null;

function openFsMinerCfgModal(row) {
    if (!row) return;
    _fsMinerCfgRow = row;
    const get = (cls, def) => { const i = row.querySelector(cls); return i ? i.value : (def || ''); };
    document.getElementById('fsmMinerName').value = get('.fs-alt');
    document.getElementById('fsmInstallUrl').value = get('.fs-url');
    document.getElementById('fsmAlgo').value = get('.fs-algo');
    document.getElementById('fsmTemplate').value = get('.fs-template', '%WAL%.%WORKER_NAME%');
    document.getElementById('fsmPool').value = get('.fs-pool');
    document.getElementById('fsmPass').value = get('.fs-pass', 'x');
    document.getElementById('fsmUserConfig').value = get('.fs-uc');
    const miner = row.querySelector('.fs-miner').value;
    const m = CATALOG.minerById[miner];
    document.getElementById('fsMinerCfgTitle').innerHTML =
        '<i class="bi bi-gear-fill text-warning me-2"></i>Miner setup' + (m ? ' — ' + escapeHtml(m.name) : '');
    bootstrap.Modal.getOrCreateInstance(document.getElementById('fsMinerCfgModal')).show();
}

function applyFsMinerCfgFromModal() {
    const row = _fsMinerCfgRow;
    if (row && document.body.contains(row)) {
        const set = (sel, id) => { const el = row.querySelector(sel); if (el) el.value = document.getElementById(id).value; };
        set('.fs-alt', 'fsmMinerName');
        set('.fs-url', 'fsmInstallUrl');
        set('.fs-algo', 'fsmAlgo');
        set('.fs-template', 'fsmTemplate');
        set('.fs-pass', 'fsmPass');
        set('.fs-uc', 'fsmUserConfig');
        const pool = row.querySelector('.fs-pool');
        if (pool) pool.value = document.getElementById('fsmPool').value;
        updateFsCfgSummary(row);
    }
    bootstrap.Modal.getOrCreateInstance(document.getElementById('fsMinerCfgModal')).hide();
}

function clearFsMinerCfgModal() {
    document.getElementById('fsmMinerName').value = '';
    document.getElementById('fsmInstallUrl').value = '';
    document.getElementById('fsmAlgo').value = '';
    document.getElementById('fsmTemplate').value = '%WAL%.%WORKER_NAME%';
    document.getElementById('fsmPass').value = 'x';
    document.getElementById('fsmUserConfig').value = '';
}

// Hive 'Clear': reset the miner config of one miner item to defaults
function clearFsExpertFields(row) {
    if (!row) return;
    const set = (cls, val) => { const el = row.querySelector(cls); if (el) el.value = val; };
    set('.fs-alt', ''); set('.fs-url', ''); set('.fs-algo', ''); set('.fs-uc', '');
    set('.fs-template', '%WAL%.%WORKER_NAME%'); set('.fs-pass', 'x');
    updateFsCfgSummary(row);
}

function renumberFsRows(scope) {
    scope.querySelectorAll('.fs-item-row').forEach((row, i) => {
        row.dataset.idx = i;
        const num = row.querySelector('.fs-item-num');
        if (num) num.textContent = String(i + 1);
        const rem = row.querySelector('[data-action="remove-item"]');
        if (rem) rem.classList.toggle('d-none', i === 0);
    });
}

async function loadFsheets() {
    try {
        const response = await apiFetch('/api/fsheets');
        const data = await response.json();
        if (!data.success) return;
        window._fsData = {
            fsheets: data.fsheets || [],
            wallets: data.wallets || [],
            active: data.active || {},
            rig_config: data.rig_config || {}
        };
        // The builder opens empty via "Add flight sheet" (no live-config prefill);
        // keep the wallet dropdowns in sync with the library
        refreshFsWalletOptions();
        // While an inline editor is open, keep its unsaved edits on screen
        if (!window._fsExpandedId) renderFsheets();
    } catch (e) {
        console.error('Failed to load flight sheets:', e);
    }
}

function resolveItemWallet(item, wallets) {
    if (!item) return '';
    const w = (wallets || []).find(x => x.id === item.wallet);
    return w ? w.address : (item.wallet || '');
}

function fsMatchesLive(f, wallets, active, rc) {
    // Applied sheets are attached by id (FS_ID in wallet.conf, like the Hive worker FS);
    // fall back to the name marker, then to the live config comparison
    if (active.fs_id) return String(f.id || '') === String(active.fs_id);
    if (active.fs_name) return String(f.name || '') === String(active.fs_name);
    const it = (f.items && f.items[0]) || {};
    const liveCoin = String(active.coin || rc.coin || '').toLowerCase();
    const liveWallet = active.wallet || rc.wallet || '';
    const livePool = active.pool || rc.pool || '';
    const liveMiner = String(active.miner || rc.miner || '').toLowerCase();
    return liveCoin !== '' &&
        String(it.coin || '').toLowerCase() === liveCoin &&
        String(it.pool || '') === livePool &&
        String(it.miner || '').toLowerCase() === liveMiner &&
        resolveItemWallet(it, wallets) === liveWallet;
}

function renderFsheets() {
    const container = document.getElementById('fsheetsContainer');
    const data = window._fsData;
    if (!data) return;
    const wallets = data.wallets;
    const active = data.active;
    const rc = data.rig_config || {};

    // Live rig config shown as a pseudo-row when it does not match any saved sheet
    const rcHasContent = rc.wallet || rc.pool;
    const anyMatch = data.fsheets.some(f => fsMatchesLive(f, wallets, active, rc));
    let entries = data.fsheets.map(f => ({ f: f, applied: fsMatchesLive(f, wallets, active, rc), live: false }));
    if (rcHasContent && !anyMatch) {
        entries.unshift({ f: {
            id: '__rig__', name: rc.name || 'Current mining config',
            coin: rc.coin || '?', items: [{ coin: rc.coin || '', wallet: rc.wallet || '', pool: rc.pool || '—', miner: rc.miner || 'none' }],
            fav: false
        }, applied: true, live: true });
    }

    renderFsChips(entries);

    // Chip filters (coins / wallets / pools)
    const chips = window._fsChips || {};
    const shown = entries.filter(e => fsMatchesChips(e, chips));
    shown.sort((a, b) => String(a.f.name).localeCompare(String(b.f.name)));

    const counter = document.getElementById('fsheetsCount');
    if (counter) counter.textContent = shown.length + ' of ' + entries.length + ' shown';

    if (!shown.length) {
        container.innerHTML = '<div class="text-center text-muted small py-3">' +
            (entries.length ? 'No flight sheets match this filter.' : 'No flight sheets yet. Build one above or import.') + '</div>';
        return;
    }

    container.innerHTML = shown.map(fsRowHtml).join('');
}

function fsMatchesChips(entry, chips) {
    if (!chips) return true;
    const wallets = (window._fsData && window._fsData.wallets) || [];
    const items = entry.f.items || [];
    if (chips.coin &&
        !items.some(x => String(x.coin || '').toUpperCase() === chips.coin) &&
        String(entry.f.coin || '').toUpperCase() !== chips.coin) return false;
    if (chips.wallet && !items.some(x => walletAddressLabel(x.wallet, wallets) === chips.wallet)) return false;
    if (chips.pool && !items.some(x => String(x.pool || '') === chips.pool)) return false;
    return true;
}

// Chip filter rows: coins / wallets / pools used by the sheets (Hive cloud style)
function renderFsChips(entries) {
    const boxes = {
        coin: document.getElementById('fsChipsCoins'),
        wallet: document.getElementById('fsChipsWallets'),
        pool: document.getElementById('fsChipsPools')
    };
    const wallets = (window._fsData && window._fsData.wallets) || [];
    const byCoin = {}, byWallet = {}, byPool = {};
    entries.forEach(({ f }) => {
        const items = f.items || [];
        new Set(items.map(x => String(x.coin || '').toUpperCase()).filter(Boolean)
            .concat(f.coin ? [String(f.coin).toUpperCase()] : []))
            .forEach(c => { byCoin[c] = (byCoin[c] || 0) + 1; });
        const it = items[0] || {};
        if (it.wallet) {
            const l = walletAddressLabel(it.wallet, wallets);
            if (l) byWallet[l] = (byWallet[l] || 0) + 1;
        }
        if (it.pool) byPool[it.pool] = (byPool[it.pool] || 0) + 1;
    });
    window._fsChipsExp = window._fsChipsExp || {};
    window._fsChips = window._fsChips || {};
    const chip = (kind, value, label, count, av) =>
        '<button type="button" class="chip-btn' + (window._fsChips[kind] === value ? ' active' : '') + '" data-chip="' + kind + '" data-value="' + escapeHtml(value) + '" title="Filter flight sheets">' +
        (av || '') + '<span>' + escapeHtml(label) + '</span>' + (count !== undefined ? ' <span class="chip-count">' + count + '</span>' : '') + '</button>';
    const fill = (box, kind, dict, avFn, limit, moreLabel) => {
        if (!box) return;
        const keys = Object.keys(dict).sort();
        if (!keys.length) { box.innerHTML = ''; return; }
        let shown = keys;
        let html = '';
        if (keys.length > limit && !window._fsChipsExp[kind]) shown = keys.slice(0, limit);
        html = shown.map(k => chip(kind, k, k, dict[k], avFn ? avFn(k) : '')).join('');
        if (keys.length > shown.length) {
            html += '<button type="button" class="chip-btn" data-chip="' + kind + '" data-action="more" title="Show all">… ' + (keys.length - shown.length) + ' ' + moreLabel + '</button>';
        }
        box.innerHTML = html;
    };
    fill(boxes.coin, 'coin', byCoin, c => coinAvatarHtml(c), 10, 'more coins');
    fill(boxes.wallet, 'wallet', byWallet, null, 8, 'more wallets');
    fill(boxes.pool, 'pool', byPool, null, 8, 'more pools');
}

// One flight sheet row (Hive worker page style).
// Collapsed by default; a click (chevron or the row itself) expands the detailed
// card — wallet address with copy, pool URLs, miner config details. Several rows
// can be expanded at once. Edit (kebab) opens the inline editor panel instead.
function fsRowHtml({ f, applied, live }) {
    const items = (f.items && f.items.length ? f.items : [{}]);
    const wallets = (window._fsData && window._fsData.wallets) || [];
    const coins = Array.from(new Set(items.map(x => String(x.coin || '').toUpperCase()).filter(Boolean)));
    const it0 = items[0] || {};
    const fid = escapeHtml(f.id);
    const extra = items.length > 1 ? ' <span class="fs-multi" title="' + items.length + ' miner items">+' + (items.length - 1) + '</span>' : '';
    const infoOpen = !!(window._fsInfoOpen && window._fsInfoOpen.has(f.id));
    const editOpen = window._fsExpandedId === f.id;
    const isLibWallet = !!(it0.wallet && wallets.some(x => x.id === it0.wallet));
    const walletLabel = it0.wallet ? walletAddressLabel(it0.wallet, wallets) : 'Configured in miner';
    const walletAddr = resolveItemWallet(it0, wallets);
    // Raw-address sheets (and the live rig config): the label IS the address —
    // show it in full once (mono, wraps), no 18-char '…' copy above the same string
    const walletHtml = !it0.wallet
        ? '<div class="fs-info-line fw-semibold">Configured in miner</div>'
        : isLibWallet
            ? '<div class="fs-info-line fs-wrap fw-semibold" title="' + escapeHtml(walletLabel) + '">' + escapeHtml(walletLabel) + '</div>' +
              '<div class="fs-info-line fs-wrap font-monospace text-muted" title="Wallet address: ' + escapeHtml(walletAddr) + '">' + escapeHtml(walletAddr) + '</div>'
            : '<div class="fs-info-line fs-wrap font-monospace text-muted" title="Wallet address: ' + escapeHtml(walletAddr) + '">' + escapeHtml(walletAddr) + '</div>';
    const poolLabel = it0.pool || 'Configured in miner';
    const minerLabel = (it0.miner && it0.miner !== 'none') ? it0.miner : 'none';
    // Algo from the sheet item; for the applied sheet fall back to the miner's live algo
    const algoLabel = it0.algo || (applied && lastStatsData && lastStatsData.miner_algo ? String(lastStatsData.miner_algo) : '');
    const run = '<button type="button" class="fs-run' + (applied ? ' active' : '') + '" data-action="apply" data-id="' + fid + '" title="' + (applied ? 'Re-apply this flight sheet' : 'Run this flight sheet') + '">' +
        '<i class="bi bi-rocket-takeoff' + (applied ? '-fill' : '') + '"></i></button>';
    const chevron = '<button type="button" class="fs-details' + (infoOpen ? ' open' : '') + '" data-action="info" data-id="' + fid + '" title="Details">' +
        '<i class="bi bi-chevron-down"></i></button>';
    // Kebab menu: live rig config vs saved sheet (active sheets have no Delete)
    let kebabItems;
    if (live) {
        kebabItems =
            '<li><button type="button" class="dropdown-item" data-action="edit" data-id="' + fid + '"><i class="bi bi-pencil me-2"></i>Edit</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="duplicate" data-id="' + fid + '"><i class="bi bi-files me-2"></i>Duplicate</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="export" data-id="' + fid + '"><i class="bi bi-download me-2"></i>Export</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="copy" data-id="' + fid + '"><i class="bi bi-clipboard me-2"></i>To clipboard</button></li>' +
            '<li><hr class="dropdown-divider"></li>' +
            '<li><button type="button" class="dropdown-item text-warning" data-action="unset"><i class="bi bi-eject me-2"></i>Unset</button></li>';
    } else {
        const del = applied
            ? '<li><button type="button" class="dropdown-item text-warning" data-action="unset"><i class="bi bi-eject me-2"></i>Unset</button></li>'
            : '<li><button type="button" class="dropdown-item text-danger" data-action="delete" data-id="' + fid + '"><i class="bi bi-trash me-2"></i>Delete</button></li>';
        kebabItems =
            '<li><button type="button" class="dropdown-item" data-action="edit" data-id="' + fid + '"><i class="bi bi-pencil me-2"></i>Edit</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="duplicate" data-id="' + fid + '"><i class="bi bi-files me-2"></i>Duplicate</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="export" data-id="' + fid + '"><i class="bi bi-download me-2"></i>Export</button></li>' +
            '<li><button type="button" class="dropdown-item" data-action="copy" data-id="' + fid + '"><i class="bi bi-clipboard me-2"></i>To clipboard</button></li>' +
            '<li><hr class="dropdown-divider"></li>' + del;
    }
    const kebab = '<div class="dropdown">' +
        '<button type="button" class="fs-kebab" data-bs-toggle="dropdown" aria-expanded="false" title="More actions"><i class="bi bi-three-dots-vertical"></i></button>' +
        '<ul class="dropdown-menu dropdown-menu-end">' + kebabItems + '</ul>' +
        '</div>';

    let html = '<div class="fsheet-row2 fs-row' + (applied ? ' is-active' : '') + '">' +
        '<div class="fs-row-left" data-action="info" data-id="' + fid + '" role="button">' +
            '<div class="fs-row-coins">' +
                (coins.length
                    ? coins.map(c => coinAvatarHtml(c)).join('<span class="fs-plus">+</span>')
                    : coinAvatarHtml('')) +
            '</div>' +
            '<div class="fs-name text-truncate" title="' + escapeHtml(f.name) + '">' + escapeHtml(f.name) +
                (live ? ' <span class="badge bg-secondary small" title="Running from the rig config, not saved in the library">live</span>' : '') +
                extra +
            '</div>' +
            '<div class="fs-row-info min-w-0">' +
                walletHtml +
                (algoLabel
                    ? '<div class="fs-info-line text-truncate" title="Algorithm"><span class="font-monospace small">' + escapeHtml(algoLabel) + '</span></div>'
                    : '') +
                '<div class="fs-info-line text-muted text-truncate" title="' + escapeHtml(poolLabel) + '">' + escapeHtml(poolLabel) + '</div>' +
                '<div class="fs-info-line text-truncate"><span class="font-monospace small">' + escapeHtml(minerLabel) + '</span>' + minerBadgesHtml(it0.miner) + '</div>' +
            '</div>' +
        '</div>' +
        '<div class="fs-row-right">' +
            '<div class="fs-actions d-flex gap-1 align-items-center justify-content-end">' + run + chevron + kebab + '</div>' +
        '</div>' +
    '</div>';

    // Expanded info card (Hive details view) — available for every sheet
    if (infoOpen) {
        const walletW = resolveItemWallet(it0, wallets);
        const walletName = live ? 'Configured in miner' : (it0.wallet ? walletAddressLabel(it0.wallet, wallets) : 'Configured in miner');
        const isCustom = it0.miner === 'custom';
        const tpl = it0.template || '%WAL%.%WORKER_NAME%';
        const pass = it0.pass || 'x';
        const details = [];
        if (it0.pool) details.push(['Url', it0.pool]);
        if (it0.algo) details.push(['Algo', it0.algo]);
        if (isCustom || it0.pass) details.push(['Pass', pass]);
        details.push(['Miner', it0.miner_alt || minerLabel]);
        if (isCustom) details.push(['Template', tpl]);
        if (it0.install_url) details.push(['Install Url', it0.install_url]);
        if (it0.user_config) details.push(['User Config', it0.user_config]);
        const detailsHtml = details.map(([k, v]) =>
            '<div class="fs-act-line"><span class="fs-act-k">' + k + '</span> <span class="fs-act-v font-monospace">' + escapeHtml(v) + '</span></div>'
        ).join('');
        html += '<div class="fs-info-card">' +
            '<div class="fs-active-grid">' +
                '<div class="fs-act-col fs-act-coins">' +
                    (coins.length
                        ? coins.map(c => coinAvatarHtml(c)).join('<span class="fs-plus">+</span>')
                        : coinAvatarHtml('')) +
                '</div>' +
                '<div class="fs-act-col min-w-0">' +
                    '<div class="fs-act-name text-truncate">' + escapeHtml(walletName) + extra + '</div>' +
                    '<div class="fs-act-label">Wallet address</div>' +
                    (walletW
                        ? '<div class="fs-act-val"><span class="font-monospace">' + escapeHtml(walletW) + '</span>' +
                          '<button type="button" class="fs-copy" data-action="copy-wallet" data-wallet="' + escapeHtml(walletW) + '" title="Copy wallet address"><i class="bi bi-clipboard"></i></button></div>'
                        : '<div class="fs-act-val text-muted">—</div>') +
                '</div>' +
                '<div class="fs-act-col min-w-0">' +
                    '<div class="fs-act-label">' + (it0.pool ? 'Pool URLs' : 'Configured in miner') + '</div>' +
                    (it0.pool
                        ? '<div class="fs-act-val"><span class="font-monospace">' + escapeHtml(it0.pool) + '</span></div>'
                        : '<div class="fs-act-val text-muted">Configured in miner</div>') +
                '</div>' +
                '<div class="fs-act-col min-w-0">' +
                    '<div class="fs-act-name text-truncate"><span class="font-monospace">' + escapeHtml(it0.miner_alt || minerLabel) +
                        (isCustom ? ' (c)' : '') + '</span>' + minerBadgesHtml(it0.miner) +
                    '</div>' +
                    (details.length ? '<div class="fs-act-details">' + detailsHtml + '</div>' : '') +
                '</div>' +
            '</div>' +
            '<div class="fs-active-foot">' + escapeHtml(f.name) + '</div>' +
        '</div>';
    }

    // Inline editor panel (kebab -> Edit); not for the live rig config (it is not a saved sheet)
    if (editOpen && !live) html += fsExpandHtml(f);
    return html;
}

// Inline edit panel revealed by the Details chevron (Hive expands the row in place)
function fsExpandHtml(f) {
    const fid = escapeHtml(f.id);
    const items = (f.items && f.items.length ? f.items : [{}]);
    return '<div class="fs-expand" data-expand="' + fid + '">' +
        '<div class="fs-expand-items">' + items.map((it, i) => builderRowHtml(i, it)).join('') + '</div>' +
        '<div class="d-flex justify-content-end gap-2 mt-2">' +
            '<button type="button" class="btn btn-sm btn-outline-secondary" data-action="expand-clear" data-id="' + fid + '">Clear</button>' +
            '<button type="button" class="btn btn-sm btn-outline-secondary" data-action="expand-cancel" data-id="' + fid + '">Cancel</button>' +
            '<button type="button" class="btn btn-sm btn-primary fw-semibold" data-action="expand-save" data-id="' + fid + '">Apply</button>' +
        '</div>' +
    '</div>';
}

async function saveExpandedFsheet(fid) {
    const f = findFsheet(fid);
    const container = document.getElementById('fsheetsContainer');
    const panel = container && container.querySelector('[data-expand="' + fid + '"]');
    if (!f || !panel) return;
    const items = collectBuilderItems(panel);
    if (!items.length) { showToast('Add at least one miner item.', false); return; }
    const err = validateFsItems(items);
    if (err) { showToast(err, false); return; }
    try {
        const response = await apiFetch('/api/fsheets/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ fsheet: { id: f.id, name: f.name, coin: items[0].coin, fav: f.fav, items: items } })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Flight sheet updated.' : 'Failed to save flight sheet.'), !!data.success);
        if (data.success) {
            window._fsExpandedId = null;
            loadFsheets();
        }
    } catch (e) {
        showToast('Network error saving flight sheet.', false);
    }
}

function walletAddressLabel(walletRef, wallets) {
    const w = (wallets || []).find(x => x.id === walletRef);
    if (w) return w.name;
    if (!walletRef) return 'Configured in miner';
    return walletRef.length > 18 ? walletRef.slice(0, 18) + '…' : walletRef;
}

// Hive 'Unset': leave the rig without a flight sheet (miner stopped)
window.unsetFsheet = async function() {
    if (!confirm('Unset the active flight sheet? The rig will have no flight sheet and the miner will be stopped.')) return;
    try {
        const response = await apiFetch('/api/fsheets/unset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({})
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Flight sheet unset.' : 'Failed to unset flight sheet.'), !!data.success);
        if (data.success) setTimeout(() => { fetchStats(); loadFsheets(); }, 1500);
    } catch (e) {
        showToast('Network error unsetting flight sheet.', false);
    }
};

async function copyWalletAddress(addr) {
    if (!addr) return;
    let ok = false;
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(addr);
            ok = true;
        } else {
            ok = copyTextFallback(addr);
        }
    } catch (e) {
        ok = copyTextFallback(addr);
    }
    showToast(ok ? 'Wallet address copied.' : 'Copy failed.', ok);
}

window.applyFsheet = async function(fid) {
    try {
        const response = await apiFetch('/api/fsheets/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: fid })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Applied.' : 'Failed to apply.'), !!data.success);
        if (data.success) setTimeout(() => { fetchStats(); loadFsheets(); }, 2500);
    } catch (e) {
        showToast('Network error applying flight sheet.', false);
    }
};

function findFsheet(fid) {
    const data = window._fsData;
    if (data && fid === '__rig__') return liveConfigAsSheet();
    return data ? (data.fsheets || []).find(x => x.id === fid) : null;
}

// The rig's live mining config shaped like a flight sheet (for Edit/Duplicate/Export)
function liveConfigAsSheet() {
    const rc = (window._fsData && window._fsData.rig_config) || {};
    return {
        id: '__rig__',
        name: rc.name || 'Current mining config',
        coin: rc.coin || '',
        fav: false,
        items: [{
            coin: rc.coin || '', wallet: rc.wallet || '', pool: rc.pool || '',
            miner: rc.miner || 'none', miner_alt: '', install_url: '', algo: '',
            user_config: '', template: '', pass: ''
        }]
    };
}

// Kebab 'Edit' on the live rig config: open the builder prefilled with it
function editLiveConfig() {
    const live = liveConfigAsSheet();
    openFsBuilder();
    window._fsBuilderItems = JSON.parse(JSON.stringify(live.items));
    rebuildFsItemsContainer();
    if (live.name && live.name !== 'Current mining config') document.getElementById('fsName').value = live.name;
}

// Kebab 'Duplicate' on the live rig config: save it into the library
async function duplicateLiveConfig() {
    const live = liveConfigAsSheet();
    const name = (live.name && live.name !== 'Current mining config') ? live.name + ' (copy)' : 'Rig config ' + new Date().toISOString().slice(0, 10);
    try {
        const response = await apiFetch('/api/fsheets/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ fsheet: { id: '', name: name, coin: live.coin, fav: false, items: live.items } })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Saved to the library.' : 'Failed to save.'), !!data.success);
        if (data.success) loadFsheets();
    } catch (e) {
        showToast('Network error saving flight sheet.', false);
    }
}

window.deleteFsheet = async function(fid) {
    if (!confirm('Delete this flight sheet?')) return;
    try {
        const response = await apiFetch('/api/fsheets/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: fid })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Deleted.' : 'Failed to delete.'), !!data.success);
        if (data.success) loadFsheets();
    } catch (e) {
        showToast('Network error deleting flight sheet.', false);
    }
};

window.duplicateFsheet = async function(fid) {
    const f = findFsheet(fid);
    if (!f) return;
    try {
        const response = await apiFetch('/api/fsheets/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ fsheet: {
                id: '', name: (f.name || 'flight sheet') + ' (copy)',
                coin: f.coin || '', fav: false, items: f.items || []
            } })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Duplicated.' : 'Failed to duplicate.'), !!data.success);
        if (data.success) loadFsheets();
    } catch (e) {
        showToast('Network error duplicating flight sheet.', false);
    }
};

function fsheetExportJson(f) {
    return JSON.stringify({ name: f.name, coin: f.coin, fav: !!f.fav, items: f.items || [] }, null, 2);
}

window.exportFsheet = function(fid) {
    const f = findFsheet(fid);
    if (!f) return;
    try {
        const blob = new Blob([fsheetExportJson(f)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fsheet_' + String(f.name || 'export').replace(/[^\w\-]+/g, '_').slice(0, 40) + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    } catch (e) {
        showToast('Export failed.', false);
    }
};

function copyTextFallback(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
}

window.copyFsheet = async function(fid) {
    const f = findFsheet(fid);
    if (!f) return;
    const json = fsheetExportJson(f);
    let ok = false;
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(json);
            ok = true;
        } else {
            ok = copyTextFallback(json);
        }
    } catch (e) {
        ok = copyTextFallback(json);
    }
    showToast(ok ? 'Flight sheet JSON copied to clipboard.' : 'Copy failed — use Export instead.', ok);
};

// Delegated handlers for all flight sheet row + inline editor actions
function setupFsheetsContainer() {
    const container = document.getElementById('fsheetsContainer');
    if (!container) return;
    container.classList.add('fs-scroll');
    container.addEventListener('click', (e) => {
        const target = e.target.closest('[data-action]');
        if (!target || !container.contains(target)) return;
        const action = target.dataset.action;
        const fid = target.dataset.id;
        if (action === 'apply' || action === 'duplicate' ||
            action === 'export' || action === 'copy' || action === 'delete' || action === 'unset') {
            if (!fid && action !== 'unset') return;
            if (action === 'apply') applyFsheet(fid);
            else if (action === 'duplicate') (fid === '__rig__') ? duplicateLiveConfig() : duplicateFsheet(fid);
            else if (action === 'export') exportFsheet(fid);
            else if (action === 'copy') copyFsheet(fid);
            else if (action === 'delete') deleteFsheet(fid);
            else if (action === 'unset') unsetFsheet();
            return;
        }
        if (action === 'copy-wallet') {
            copyWalletAddress(target.dataset.wallet || '');
            return;
        }
        if (action === 'info') {
            // Hive: click toggles the detailed view; several sheets can stay expanded
            if (!fid) return;
            window._fsInfoOpen = window._fsInfoOpen || new Set();
            if (window._fsInfoOpen.has(fid)) window._fsInfoOpen.delete(fid);
            else window._fsInfoOpen.add(fid);
            renderFsheets();
        } else if (action === 'edit') {
            if (!fid) return;
            if (fid === '__rig__') editLiveConfig();
            else window._fsExpandedId = (window._fsExpandedId === fid) ? null : fid;
            renderFsheets();
        } else if (action === 'expand-cancel') {
            window._fsExpandedId = null;
            renderFsheets();
        } else if (action === 'expand-save') {
            if (fid) saveExpandedFsheet(fid);
        } else if (action === 'expand-clear') {
            const panel = container.querySelector('[data-expand="' + fid + '"]');
            if (panel) panel.querySelectorAll('.fs-item-row').forEach(clearFsExpertFields);
        } else if (action === 'wallet-add') {
            const row = target.closest('.fs-item-row');
            const coin = row ? row.querySelector('.fs-coin').value.trim().toUpperCase() : '';
            showWalletModal({ coin: coin });
        } else if (action === 'miner-setup') {
            openFsMinerCfgModal(target.closest('.fs-item-row'));
        } else if (action === 'remove-item') {
            const panel = target.closest('.fs-expand');
            const row = target.closest('.fs-item-row');
            if (panel && row) {
                if (panel.querySelectorAll('.fs-item-row').length <= 1) {
                    row.outerHTML = builderRowHtml(0, {});
                } else {
                    row.remove();
                }
                renumberFsRows(panel);
            }
        }
    });
    // Inline editor rows behave like the builder rows
    container.addEventListener('change', onFsRowChange);
    container.addEventListener('input', onFsRowInput);
    container.addEventListener('focusin', function(e) {
        if (e.target.classList.contains('fs-pool')) updatePoolDatalist();
    });
    // Keep dropdown menus visible above the scroll container while open
    document.addEventListener('show.bs.dropdown', (e) => {
        if (container.contains(e.target)) container.classList.add('dd-open');
    });
    document.addEventListener('hidden.bs.dropdown', (e) => {
        if (container.contains(e.target)) container.classList.remove('dd-open');
    });
}

// Chip filter clicks: coins / wallets / pools
function setupFsChips() {
    const wrap = document.querySelector('.fs-chips');
    if (!wrap) return;
    wrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-chip]');
        if (!btn) return;
        const kind = btn.dataset.chip;
        if (btn.dataset.action === 'more') {
            window._fsChipsExp = window._fsChipsExp || {};
            window._fsChipsExp[kind] = true;
            renderFsheets();
            return;
        }
        window._fsChips = window._fsChips || {};
        window._fsChips[kind] = (window._fsChips[kind] === btn.dataset.value) ? '' : btn.dataset.value;
        renderFsheets();
    });
}

// Normalize an imported flight sheet (ours, or a HiveOS export with nested
// wallet/pool objects and an items[] array) into the items[]-based model
function normalizeFsheetItems(parsed) {
    const roots = Array.isArray(parsed) ? parsed : [parsed];
    const out = [];
    for (const root of roots) {
        if (!root || typeof root !== 'object') continue;
        if (Array.isArray(root.items)) {
            // items[] export: ours {name, items[]} or HiveOS {name, items:[{coin, pool_urls, wal_id, miner, miner_alt, miner_config}]}
            const items = root.items.map(it => {
                if (!it || typeof it !== 'object') return null;
                const mc = it.miner_config || {};
                let wallet = it.wallet;
                if (wallet && typeof wallet === 'object') wallet = wallet.address || wallet.id || '';
                if (wallet && typeof wallet !== 'string') wallet = '';
                return {
                    coin: String(it.coin || ''),
                    wallet: String(wallet || ''),
                    pool: String(it.pool || mc.url || (it.pool_urls && it.pool_urls[0]) || ''),
                    miner: String(it.miner || 'none'),
                    miner_alt: String(it.miner_alt || ''),
                    install_url: String(mc.install_url || ''),
                    algo: String(mc.algo || ''),
                    user_config: String(mc.user_config || '')
                };
            }).filter(Boolean);
            if (!items.length) continue;
            out.push({
                id: '', name: String(root.name || ''), coin: String(root.coin || items[0].coin || ''),
                fav: !!root.fav, items: items
            });
        } else {
            let wallet = root.wallet, pool = root.pool;
            if (wallet && typeof wallet === 'object') wallet = wallet.address || wallet.url || '';
            if (pool && typeof pool === 'object') pool = pool.url || (pool.host ? pool.host + ':' + (pool.port || '') : '');
            out.push({
                id: root.id || '', name: String(root.name || ''), coin: String(root.coin || ''),
                fav: !!root.fav,
                items: [{
                    coin: String(root.coin || ''), wallet: String(wallet || ''), pool: String(pool || ''),
                    miner: String(root.miner || 'none'), miner_alt: String(root.miner_alt || ''),
                    install_url: String(root.install_url || ''), algo: String(root.algo || ''),
                    user_config: String(root.user_config || '')
                }]
            });
        }
    }
    return out;
}

async function importFsheets() {
    const text = document.getElementById('fsheetImportText').value.trim();
    if (!text) { showToast('Nothing to import.', false); return; }
    let items;
    try {
        items = normalizeFsheetItems(JSON.parse(text));
    } catch (e) {
        showToast('Invalid JSON.', false);
        return;
    }
    if (!items.length) { showToast('Nothing to import.', false); return; }
    let ok = 0;
    for (const item of items) {
        try {
            const response = await apiFetch('/api/fsheets/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify({ fsheet: item })
            });
            const data = await response.json();
            if (data.success) ok += 1; else showToast(data.message || 'Import failed for one entry.', false);
        } catch (e) { /* keep going */ }
    }
    if (ok) showToast('Imported ' + ok + ' flight sheet' + (ok === 1 ? '' : 's') + '.', true);
    bootstrap.Modal.getOrCreateInstance(document.getElementById('fsheetImportModal')).hide();
    loadFsheets();
}

async function importFromClipboard() {
    let text = '';
    try {
        if (navigator.clipboard && window.isSecureContext) {
            text = await navigator.clipboard.readText();
        }
    } catch (e) { text = ''; }
    if (!text) {
        showToast('Clipboard is not available over plain HTTP — paste with Ctrl+V.', false);
        return;
    }
    document.getElementById('fsheetImportText').value = text;
}

// Switch the dashboard section tabs (GPUs / Wallets / Flight Sheets)
function showDashTab(tab) {
    activeDashTab = tab;
    const isGpus = tab === 'gpus';
    const isGpusCards = isGpus && activeHardwareTab === 'gpus';
    const isIgpu = isGpus && activeHardwareTab !== 'gpus';
    [['dashTabGpusBtn', isGpus], ['dashTabFansBtn', tab === 'fans'], ['dashTabWalletsBtn', tab === 'wallets'],
     ['dashTabFsheetsBtn', tab === 'fsheets'], ['dashTabPresetsBtn', tab === 'presets'],
     ['dashTabServicesBtn', tab === 'services'], ['dashTabStatsBtn', tab === 'stats'],
     ['dashTabUpdatesBtn', tab === 'updates']].forEach(([id, on]) => {
        const b = document.getElementById(id);
        b.classList.toggle('btn-primary', on);
        b.classList.toggle('btn-outline-primary', !on);
        b.classList.toggle('active', on);
    });
    // GPUs tab shows the gpu or igpu grid per the hardware sub-switch
    document.getElementById('gpuContainer').classList.toggle('d-none', !isGpusCards);
    document.getElementById('igpuContainer').classList.toggle('d-none', !isIgpu);
    // CPU Mining card lives in the CPU iGPU sub-view
    document.getElementById('cpuCardContainer').classList.toggle('d-none', !isIgpu);
    updateOcAllVisibility();
    document.getElementById('walletsTabContainer').classList.toggle('d-none', tab !== 'wallets');
    document.getElementById('fansTabContainer').classList.toggle('d-none', tab !== 'fans');
    document.getElementById('presetsTabContainer').classList.toggle('d-none', tab !== 'presets');
    document.getElementById('servicesTabContainer').classList.toggle('d-none', tab !== 'services');
    document.getElementById('fsheetsTabContainer').classList.toggle('d-none', tab !== 'fsheets');
    document.getElementById('statsTabContainer').classList.toggle('d-none', tab !== 'stats');
    document.getElementById('updatesTabContainer').classList.toggle('d-none', tab !== 'updates');
    // GPUs tab header (sub-view switch + actions) only makes sense on the GPUs tab
    document.getElementById('gpusTabControls').classList.toggle('d-none', !isGpus);
    if (isWalletsTab(tab)) renderWallets();
    if (tab === 'fsheets') loadFsheets();
    if (tab === 'fans') { loadAutofan(); loadFans(); renderAfLiveChips(); }
    if (tab === 'presets') loadOcPresetsList();
    if (tab === 'stats') loadMetricsTab();
    if (tab === 'services') loadHardwareWatchdog();
    if (tab === 'updates') {
        // fresh rig list/online flags feed the version table + re-check the banner
        cuLatestRetries = 0; // every fresh visit to the tab gets its catch-up polls
        loadClusterData(true).then(() => refreshClusterUpdate());
        checkUpdate();
    }
}

function isWalletsTab(tab) { return tab === 'wallets'; }

function openWalletModal() {
    // Legacy entry point: open the modal in "add" mode
    showWalletModal(null);
}

function showWalletModal(entry) {
    const isEdit = !!(entry && entry.id);
    window._editingWalletId = isEdit ? entry.id : '';
    document.getElementById('walletEditTitle').innerHTML = isEdit
        ? '<i class="bi bi-wallet2 text-warning me-2"></i>Edit Wallet'
        : '<i class="bi bi-wallet2 text-warning me-2"></i>New Wallet';
    document.getElementById('walletCoinInput').value = entry ? (entry.coin || '') : '';
    document.getElementById('walletAddressInput2').value = isEdit ? (entry.address || '') : '';
    document.getElementById('walletNameInput2').value = isEdit ? (entry.name || '') : '';
    bootstrap.Modal.getOrCreateInstance(document.getElementById('walletEditModal')).show();
}

async function saveWalletFromModal() {
    const payload = {
        wallet: {
            id: window._editingWalletId || '',
            coin: document.getElementById('walletCoinInput').value.trim().toUpperCase(),
            name: document.getElementById('walletNameInput2').value.trim(),
            address: document.getElementById('walletAddressInput2').value.trim()
        }
    };
    const btn = document.getElementById('walletEditSaveBtn');
    btn.disabled = true;
    try {
        const response = await apiFetch('/api/wallets/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Wallet saved.' : 'Failed to save wallet.'), !!data.success);
        if (data.success) {
            bootstrap.Modal.getOrCreateInstance(document.getElementById('walletEditModal')).hide();
            renderWallets();
            refreshFsWalletOptions();
            loadFsheets();
        }
    } catch (err) {
        showToast('Network error saving wallet.', false);
    } finally {
        btn.disabled = false;
    }
}

window.deleteWallet = async function(wid) {
    if (!confirm('Delete this wallet?')) return;
    try {
        const response = await apiFetch('/api/wallets/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ id: wid })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Wallet removed.' : 'Failed to delete wallet.'), !!data.success);
        if (data.success) { renderWallets(); refreshFsWalletOptions(); loadFsheets(); }
    } catch (e) {
        showToast('Network error deleting wallet.', false);
    }
};

async function renderWallets() {
    try {
        const response = await apiFetch('/api/wallets');
        const data = await response.json();
        window._walletsData = { wallets: data.wallets || [], rig_used_in: data.rig_used_in || 0, rig_config: data.rig_config || {} };
        // keep the fsheet builder wallet selects in sync with the library
        window._fsData = Object.assign({}, window._fsData || {}, { wallets: window._walletsData.wallets });
        renderWalletChips();
        renderWalletTable();
    } catch (e) {
        showToast('Failed to load wallets.', false);
    }
}

function renderWalletChips() {
    const box = document.getElementById('walletCoinChips');
    const data = window._walletsData;
    if (!box || !data) return;
    const wallets = data.wallets;
    const byCoin = {};
    wallets.forEach(w => {
        const c = (w.coin || '').toUpperCase();
        if (c) byCoin[c] = (byCoin[c] || 0) + 1;
    });
    const coins = Object.keys(byCoin).sort();
    const selected = window._walletCoinFilter || '';
    const expanded = window._walletChipsExpanded;
    let chipCoins = coins;
    let moreChip = '';
    if (coins.length > 8 && !expanded) {
        chipCoins = coins.slice(0, 7);
        moreChip = '<button type="button" class="chip-btn" data-action="more" title="Show all coins">… ' + (coins.length - 7) + ' more coins</button>';
    }
    const chip = (value, label, count, av) =>
        '<button type="button" class="chip-btn' + (selected === value ? ' active' : '') + '" data-action="coin" data-coin="' + escapeHtml(value) + '" title="Filter wallets by coin">' +
        (av || '') + '<span>' + escapeHtml(label) + '</span>' + (count !== undefined ? ' <span class="chip-count">' + count + '</span>' : '') + '</button>';
    let html = chip('', 'All', wallets.length);
    html += chipCoins.map(c => chip(c, c, byCoin[c], coinAvatarHtml(c))).join('');
    if (moreChip) html += moreChip;
    box.innerHTML = html;
}

function renderWalletTable() {
    const data = window._walletsData;
    if (!data) return;
    const tbody = document.getElementById('walletsTableBody');
    const wallets = data.wallets;
    const rc = data.rig_config || {};
    const filter = window._walletCoinFilter || '';
    // Live wallet currently used by the rig's mining config (may not exist in the library);
    // rig_used_in = live config itself + saved sheets referencing the same wallet value
    const liveWallet = (rc.wallet && !wallets.some(w => walletMatchesLive(w.address, rc.wallet)))
        ? [{ id: '__rig__', coin: rc.coin || '', name: (rc.coin ? rc.coin + ' wallet' : 'Active wallet') + ' (rig)', address: rc.wallet, live: true, active: true, used_in: data.rig_used_in }]
        : [];
    const rows = liveWallet.concat(wallets.filter(w => !filter || (w.coin || '').toUpperCase() === filter));
    if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted small py-3">' +
            (wallets.length ? 'No wallets for this coin.' : 'No wallets saved yet. Click Add.') + '</td></tr>';
        return;
    }
    tbody.innerHTML = rows.map(w => {
        const isActive = !!(w.active || w.live);
        const used = w.used_in || 0;
        const status = isActive
            ? '<span class="badge bg-warning-glow text-warning small" title="Wallet of the active flight sheet / live mining config">ACTIVE</span>'
            : '<span class="text-muted small">&mdash;</span>';
        const sheets = used > 0
            ? '<span class="fs-used-badge" title="Used by ' + used + ': flight sheet(s) and/or the live mining config"><i class="bi bi-rocket-takeoff-fill"></i>' + used + '</span>'
            : '<span class="fs-used-badge fs-used-none" title="Not used by any flight sheet or the live config"><i class="bi bi-rocket-takeoff"></i>0</span>';
        return '<tr class="' + (isActive ? 'wallet-row-active' : '') + '">' +
            '<td>' + coinAvatarHtml(w.coin) + '</td>' +
            '<td>' + status + '</td>' +
            '<td>' + sheets + '</td>' +
            '<td><span class="small fw-semibold">' + escapeHtml(w.name) + '</span></td>' +
            '<td><span class="small font-monospace text-muted d-inline-block text-truncate align-middle" style="max-width: 100%;" title="' + escapeHtml(w.address) + '">' + escapeHtml(w.address) + '</span></td>' +
            '<td class="text-center text-nowrap">' + (w.live ? '<span class="small text-muted">running</span>' :
                '<button type="button" class="btn btn-xs btn-outline-primary px-2" data-action="wallet-edit" data-id="' + escapeHtml(w.id) + '" title="Edit wallet"><i class="bi bi-pencil"></i></button>' +
                '<button type="button" class="btn btn-xs btn-outline-danger px-2" data-action="wallet-delete" data-id="' + escapeHtml(w.id) + '" title="Delete wallet"><i class="bi bi-trash"></i></button>') +
            '</td>' +
        '</tr>';
    }).join('');
}

// Robust match of a library wallet address against the live mining wallet
// (live templates may carry a worker suffix: 'addr.WORKER')
function walletMatchesLive(addr, live) {
    addr = String(addr || '').trim();
    live = String(live || '').trim();
    if (!addr || !live) return false;
    if (addr === live) return true;
    if (live.startsWith(addr + '.')) return true;
    const base = live.split('.')[0];
    return base.length >= 8 && addr.startsWith(base);
}

function setupWalletsContainer() {
    const chips = document.getElementById('walletCoinChips');
    if (chips) {
        chips.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            if (btn.dataset.action === 'more') {
                window._walletChipsExpanded = true;
                renderWalletChips();
            } else if (btn.dataset.action === 'coin') {
                const c = btn.dataset.coin;
                window._walletCoinFilter = (window._walletCoinFilter === c) ? '' : c;
                renderWalletChips();
                renderWalletTable();
            }
        });
    }
    const tbody = document.getElementById('walletsTableBody');
    if (tbody) {
        tbody.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn || !tbody.contains(btn)) return;
            if (btn.dataset.action === 'wallet-edit') {
                const w = ((window._walletsData || {}).wallets || []).find(x => x.id === btn.dataset.id);
                if (w) showWalletModal(w);
            } else if (btn.dataset.action === 'wallet-delete') {
                deleteWallet(btn.dataset.id);
            }
        });
    }
}

// ---------------- Extra fans control ----------------

async function loadFans() {
    const container = document.getElementById('fansContainer');
    if (!container) return;
    try {
        const response = await apiFetch('/api/fans');
        const data = await response.json();
        const fans = (data && data.fans) || [];
        const mk = data && data.mknet;
        let html = '';
        if (mk && mk.present) html += renderMknet(mk);
        if (fans.length) html += fans.map(f => {
            const id = f.hwmon + '_' + f.pwm;
            return '<div class="d-flex align-items-center gap-2 border border-secondary-subtle rounded px-2 py-1 mb-1">' +
                '<span class="fw-semibold small" style="width: 130px;" title="' + escapeHtml(f.chip) + ' pwm' + f.pwm + '">' + escapeHtml(f.label) + '</span>' +
                '<span class="small text-muted font-monospace" style="width: 80px;">' + (f.rpm !== null ? f.rpm + ' rpm' : '—') + '</span>' +
                '<input type="range" class="form-range fan-slider" min="0" max="100" value="' + f.duty + '" id="fan_' + id + '"' + (f.mode === 'auto' ? ' disabled' : '') + '>' +
                '<span class="small font-monospace" style="width: 42px;" id="fanval_' + id + '">' + f.duty + '%</span>' +
                '<div class="btn-group btn-group-sm" role="group">' +
                    '<button class="btn btn-xs ' + (f.mode === 'manual' ? 'btn-warning' : 'btn-outline-secondary') + ' py-0 px-2" onclick="setFanMode(\'' + f.hwmon + '\',' + f.pwm + ',\'manual\')" title="Manual control">M</button>' +
                    '<button class="btn btn-xs ' + (f.mode === 'auto' ? 'btn-success' : 'btn-outline-secondary') + ' py-0 px-2" onclick="setFanMode(\'' + f.hwmon + '\',' + f.pwm + ',\'auto\')" title="Automatic">A</button>' +
                '</div>' +
            '</div>';
        }).join('');
        container.innerHTML = html;
        container.querySelectorAll('.fan-slider').forEach(sl => {
            sl.addEventListener('input', function() {
                document.getElementById(this.id.replace('fan_', 'fanval_')).textContent = this.value + '%';
            });
            sl.addEventListener('change', function() {
                const parts = this.id.replace('fan_', '').split('_');
                setFanDuty(parts[0], parts[1], parseInt(this.value, 10));
            });
        });
        if (mk && mk.present) bindMknet(mk);
        if (!fans.length && !(mk && mk.present)) {
            container.innerHTML = '<div class="text-muted small">No controllable fans detected on this rig (motherboard fan headers via hwmon).</div>';
        }
    } catch (e) {
        container.innerHTML = '<div class="text-muted small">Fan control not available.</div>';
    }
}

// ---------------- 8MK_NET USB fan controller (auto/static with min/max/target) ----------------
// Untyped edits survive re-renders (auto-refresh, tab entry, manual refresh):
// they live in window._mknetUI and are dropped after a successful Apply or a rig switch.

function mknetUi() {
    if (!window._mknetUI) window._mknetUI = { mode: 'auto' };
    return window._mknetUI;
}

const MKNET_FIELD_KEYS = { mkTargetTemp: 'target_temp', mkTargetMem: 'target_mem_temp',
    mkMinFan: 'min_fan', mkMaxFan: 'max_fan', mkStaticSpeed: 'static_speed' };

const MKNET_DEFAULTS = { target_temp: 60, target_mem_temp: 90, min_fan: 5, max_fan: 100, static_speed: 70 };

function renderMknet(mk) {
    const st = mk.stats || {};
    const cfg = mk.config || {};
    const ui = window._mknetUI;
    const mode = (ui && ui.mode) ? ui.mode : (cfg.auto === false ? 'static' : 'auto');
    const val = (k, d) => (ui && ui[k] !== undefined && ui[k] !== null && ui[k] !== '')
        ? ui[k] : ((cfg[k] !== undefined && cfg[k] !== null) ? cfg[k] : d);
    const fans = st.casefan || [];
    const sensor = (st.thermosensors && st.thermosensors.length) ? st.thermosensors[0] : null;
    // Speed color: green -> yellow -> red (hue 130 -> 0)
    const speedColor = v => {
        const h = Math.round(130 - v * 1.3);
        return ' style="color:hsl(' + h + ',85%,70%);border-color:hsla(' + h + ',85%,60%,0.45);background:hsla(' + h + ',85%,60%,0.08);"';
    };
    const chips = (sensor !== null
            ? '<span class="mk-chip mk-temp" title="Controller thermosensor"><i class="bi bi-thermometer-half"></i> ' + sensor + '°C</span>'
            : '')
        + fans.map((v, i) =>
            '<span class="mk-chip mk-live' + (v > 0 ? '' : ' mk-off') + '"' + (v > 0 ? speedColor(v) : '') +
            ' title="Fan channel ' + (i + 1) + ' speed"><i class="bi bi-fan"></i> ' + (v > 0 ? v + '%' : '—') + '</span>'
        ).join('');
    const num = (v, d) => (v === null || v === undefined || v === '' || isNaN(v)) ? d : v;
    const fld = (id, label, v, def, extra) =>
        '<div><label class="form-label small text-muted mb-1" for="' + id + '">' + label + '</label>' +
        '<input type="number" class="form-control form-control-sm bg-dark-input" style="width: 88px;" id="' + id + '" value="' + num(v, def) + '"' + (extra || '') + '></div>';
    return '<div class="border border-secondary-subtle rounded p-3 mb-2" id="mknetBlock" data-mode="' + mode + '">' +
        '<div class="d-flex justify-content-between align-items-center mb-3">' +
            '<span class="fw-semibold small"><i class="bi bi-usb-plug text-info"></i> ' + escapeHtml(mk.label || '8MK_NET USB controller') + '</span>' +
        '</div>' +
        (chips
            ? '<div class="d-flex flex-wrap gap-2 mb-3">' + chips + '</div>'
            : '<div class="text-muted small mb-3">No data from the controller yet (it reports every ~2 min).</div>') +
        '<div class="d-flex align-items-center gap-3 mb-3">' +
            '<div class="btn-group btn-group-sm" role="group">' +
                '<button type="button" class="btn btn-xs py-0 px-2" id="mkAutoBtn">Auto</button>' +
                '<button type="button" class="btn btn-xs py-0 px-2" id="mkStaticBtn">Static</button>' +
            '</div>' +
            '<span class="small text-muted">Auto keeps the lowest speed within the range to hold the target temperature.</span>' +
        '</div>' +
        '<div class="d-flex flex-wrap gap-3 mb-3 mk-auto-field">' +
            fld('mkTargetTemp', 'Target temp, °C', val('target_temp'), MKNET_DEFAULTS.target_temp) +
            fld('mkTargetMem', 'Target MEM, °C', val('target_mem_temp'), MKNET_DEFAULTS.target_mem_temp) +
            fld('mkMinFan', 'Min fan, %', val('min_fan'), MKNET_DEFAULTS.min_fan) +
            fld('mkMaxFan', 'Max fan, %', val('max_fan'), MKNET_DEFAULTS.max_fan) +
        '</div>' +
        '<div class="d-flex flex-wrap gap-3 mb-3 mk-static-field">' +
            fld('mkStaticSpeed', 'Static speed, %', val('static_speed'), MKNET_DEFAULTS.static_speed, ' min="0" max="100"') +
        '</div>' +
        '<div class="d-flex justify-content-end gap-2">' +
            '<button type="button" class="btn btn-sm btn-outline-secondary px-3" id="mkResetBtn">Reset</button>' +
            '<button type="button" class="btn btn-sm btn-primary px-4" id="mkApplyBtn">Apply</button>' +
        '</div>' +
    '</div>';
}

function mknetSyncModeUI() {
    const block = document.getElementById('mknetBlock');
    if (!block) return;
    const mode = block.dataset.mode === 'static' ? 'static' : 'auto';
    block.querySelectorAll('.mk-auto-field').forEach(el => el.classList.toggle('d-none', mode !== 'auto'));
    block.querySelectorAll('.mk-static-field').forEach(el => el.classList.toggle('d-none', mode !== 'static'));
    const a = document.getElementById('mkAutoBtn'), s = document.getElementById('mkStaticBtn');
    a.classList.toggle('btn-success', mode === 'auto');
    a.classList.toggle('btn-outline-secondary', mode !== 'auto');
    s.classList.toggle('btn-warning', mode === 'static');
    s.classList.toggle('btn-outline-secondary', mode !== 'static');
}

function bindMknet() {
    const block = document.getElementById('mknetBlock');
    if (!block) return;
    mknetSyncModeUI();
    document.getElementById('mkAutoBtn').addEventListener('click', () => {
        mknetUi().mode = 'auto'; block.dataset.mode = 'auto'; mknetSyncModeUI();
    });
    document.getElementById('mkStaticBtn').addEventListener('click', () => {
        mknetUi().mode = 'static'; block.dataset.mode = 'static'; mknetSyncModeUI();
    });
    document.getElementById('mkResetBtn').addEventListener('click', () => {
        // Reset the form fields to the defaults (target 60/90, min 5, max 100,
        // static 70) keeping the currently selected mode; press Apply to apply
        const ui = mknetUi();
        ui.mode = block.dataset.mode === 'static' ? 'static' : 'auto';
        Object.assign(ui, MKNET_DEFAULTS);
        loadFans();
    });
    Object.keys(MKNET_FIELD_KEYS).forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', () => { mknetUi()[MKNET_FIELD_KEYS[id]] = el.value; });
    });
    document.getElementById('mkApplyBtn').addEventListener('click', async function() {
        const mode = block.dataset.mode;
        const val = id => document.getElementById(id) ? document.getElementById(id).value : '';
        const payload = {
            mode: mode,
            target_temp: val('mkTargetTemp'),
            target_mem_temp: val('mkTargetMem'),
            min_fan: val('mkMinFan'),
            max_fan: val('mkMaxFan'),
            static_speed: val('mkStaticSpeed')
        };
        const btn = this;
        btn.disabled = true;
        const orig = btn.innerHTML;
        btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i>';
        try {
            const response = await apiFetch('/api/fans/mknet', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify(payload)
            });
            const data = await response.json();
            showToast(data.message || (data.success ? 'Applied.' : 'Failed to apply.'), !!data.success);
            if (data.success) {
                window._mknetUI = null; // config now matches the form - reload it
                loadFans();
            }
        } catch (e) {
            showToast('Network error applying fan controller settings.', false);
        } finally {
            btn.disabled = false;
            btn.innerHTML = orig;
        }
    });
}

async function setFanMode(hwmon, pwm, mode) {
    try {
        const response = await apiFetch('/api/fans', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ hwmon, pwm, mode })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Fan updated.' : 'Failed to update fan.'), !!data.success);
        loadFans();
    } catch (e) {
        showToast('Network error controlling fan.', false);
    }
}

async function setFanDuty(hwmon, pwm, duty) {
    try {
        const response = await apiFetch('/api/fans', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ hwmon, pwm, mode: 'manual', duty })
        });
        const data = await response.json();
        if (!data.success) {
            showToast(data.message || 'Failed to set fan speed.', false);
            loadFans();
        }
    } catch (e) {
        showToast('Network error setting fan speed.', false);
    }
}

// ---------------- AutoFan (Fans tab, 1:1 HiveOS autofan page copy) ----------------
// State model mirrors the Hive cloud SPA (module 89230 constants):
//   items[i] = {mode: 'auto'|'static', static_fan, min_fan, max_fan,
//               target_temp, target_mem_temp, critical_temp}
//   common (set-all row template) = {mode:'auto', static_fan:80, min_fan:30,
//               max_fan:100, target_temp:65, target_mem_temp:90, critical_temp:90}
// Field mapping (verified against the rig's /hive/sbin/autofan + autofan.conf
// and the cloud worker.autofan JSON — keys/values are identical):
//   mode        -> CUSTOM_MODE[i] (1 = static)      cloud: items[].mode
//   static_fan  -> nvidia-oc.conf FAN[i]            cloud: items[].static_fan
//   min/max_fan -> CUSTOM_MIN_FAN/CUSTOM_MAX_FAN    cloud: items[].min_fan/max_fan
//   target_temp/target_mem_temp -> CUSTOM_TARGET_TEMP/CUSTOM_TARGET_MEM_TEMP
//   critical_temp -> CUSTOM_CRITICAL_TEMP           cloud: items[].critical_temp
//   enabled/critical_temp_action/reboot_on_errors/smart_mode -> ENABLED/
//               CRITICAL_TEMP_ACTION/REBOOT_ON_ERROR/SMART_MODE (same names in cloud)

const AF_DEFAULTS = { mode: 'auto', static_fan: 80, min_fan: 30, max_fan: 100, target_temp: 60, target_mem_temp: 90, critical_temp: 70 };
// Keys allowed per mode (Hive: Zo = auto keys, Iq = static keys)
const AF_AUTO_KEYS = ['mode', 'target_temp', 'target_mem_temp', 'min_fan', 'max_fan', 'critical_temp'];
const AF_STATIC_KEYS = ['mode', 'static_fan', 'critical_temp'];
const AF_ADV_FIELDS = [
    { id: 'afAdvStatic', key: 'static_fan' },
    { id: 'afAdvCore', key: 'target_temp' },
    { id: 'afAdvMem', key: 'target_mem_temp' },
    { id: 'afAdvMin', key: 'min_fan' },
    { id: 'afAdvMax', key: 'max_fan' },
    { id: 'afAdvCrit', key: 'critical_temp' }
];

function afEsc(v) { return escapeHtml(String(v === null || v === undefined ? '' : v)); }

function afGpuInfo(idx) {
    const g = ((lastStatsData && lastStatsData.gpus) || []).find(x => x.index === idx) || {};
    // Hive shows card names without the vendor prefix ("GeForce RTX 3070")
    const model = (g.model || '').replace(/^NVIDIA\s+/i, '') || ('GPU ' + idx);
    return {
        model: model,
        brand: g.brand || '',
        bus: g.bus_id || '',
        vram: g.vram_mb ? g.vram_mb + ' MB' : '',
        subvendor: g.subvendor || ''
    };
}

function afModeSelectHtml(mode, rowKey) {
    return '<span class="af-mode-wrap"><span class="af-ico ' + (mode === 'static' ? 'af-ico-s">S' : 'af-ico-a">A') + '</span>' +
        '<select class="gpu-fan-mode" data-row="' + rowKey + '" title="Fan mode">' +
        '<option value="auto"' + (mode !== 'static' ? ' selected' : '') + '>Auto</option>' +
        '<option value="static"' + (mode === 'static' ? ' selected' : '') + '>Static</option>' +
        '</select></span>';
}

// Applicable/blanked rule (Hive): in auto mode the static input is hidden+disabled,
// in static mode min/max/targets are hidden+disabled, critical is always editable.
function afFieldApplicable(item, field) {
    if (field === 'critical_temp' || field === 'mode') return true;
    if (field === 'static_fan') return item.mode === 'static';
    return item.mode === 'auto';
}

function afNumInput(field, rowKey, item) {
    const show = afFieldApplicable(item, field);
    const val = show ? afEsc(item[field]) : '';
    return '<input type="text" inputmode="numeric" autocomplete="off" spellcheck="false" class="af-in gpu-fan-' + field +
        '" data-row="' + rowKey + '" data-field="' + field + '" value="' + val + '"' + (show ? '' : ' disabled') + '>';
}

function afValueTds(item, rowKey) {
    return '<td><div class="af-cells">' +
            '<div class="af-cell">' + afNumInput('static_fan', rowKey, item) + '</div>' +
            '<div class="af-cell">' + afNumInput('min_fan', rowKey, item) + '</div>' +
            '<div class="af-cell">' + afNumInput('max_fan', rowKey, item) + '</div>' +
        '</div></td>' +
        '<td><div class="af-cells">' +
            '<div class="af-cell">' + afNumInput('target_temp', rowKey, item) + '</div>' +
            '<div class="af-cell">' + afNumInput('target_mem_temp', rowKey, item) + '</div>' +
        '</div></td>' +
        '<td><div class="af-cells">' +
            '<div class="af-cell">' + afNumInput('critical_temp', rowKey, item) + '</div>' +
        '</div></td>';
}

// The set-all row mirrors the per-GPU field rules: in auto mode its Static input
// is blanked+disabled, in static mode Min/Max/Target/MEM are (Critical stays editable)
function afSyncSetAllRow(mode) {
    const rules = { static_fan: mode === 'static', min_fan: mode === 'auto', max_fan: mode === 'auto',
                    target_temp: mode === 'auto', target_mem_temp: mode === 'auto', critical_temp: true };
    document.querySelectorAll('#afTableBody tr[data-gpu-row="all"] input[data-field]').forEach(el => {
        const show = rules[el.dataset.field];
        el.disabled = !show;
        if (!show) el.value = '';
    });
}

function renderAfTable() {
    const body = document.getElementById('afTableBody');
    const af = window._af;
    if (!body || !af) return;
    const d = AF_DEFAULTS;

    // Header sub-labels row (same rhythm as the input rows below it)
    const labelsRow =
        '<tr class="af-labels-row">' +
            '<td><div class="af-split">' +
                '<span>GPU</span><span>Name</span><span></span>' +
            '</div></td>' +
            '<td><div class="af-cells">' +
                '<div class="af-cell-label">Static</div>' +
                '<div class="af-cell-label">Min</div>' +
                '<div class="af-cell-label">Max</div>' +
            '</div></td>' +
            '<td><div class="af-cells">' +
                '<div class="af-cell-label">Core</div>' +
                '<div class="af-cell-label">Memory</div>' +
            '</div></td>' +
            '<td><div class="af-cells"><div class="af-cell-label">Core</div></div></td>' +
        '</tr>';

    // "Set settings for all GPU" template row (Hive keeps the MH defaults here and
    // distributes typed values into every per-GPU item on the fly)
    const setAllItem = { mode: 'auto', static_fan: '', min_fan: '', max_fan: '', target_temp: '', target_mem_temp: '', critical_temp: '' };
    const setAllRow =
        '<tr data-gpu-row="all">' +
            '<td><div class="af-split">' +
                '<span class="af-setall-text" style="grid-column: 1 / 3;">Set settings for all GPU of your worker</span>' +
                '<span>' + afModeSelectHtml('auto', 'all') + '</span>' +
            '</div></td>' +
            '<td><div class="af-cells">' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllStatic" data-field="static_fan" placeholder="' + d.static_fan + '"></div>' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllMin" data-field="min_fan" placeholder="' + d.min_fan + '"></div>' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllMax" data-field="max_fan" placeholder="' + d.max_fan + '"></div>' +
            '</div></td>' +
            '<td><div class="af-cells">' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllCore" data-field="target_temp" placeholder="' + d.target_temp + '"></div>' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllMem" data-field="target_mem_temp" placeholder="' + d.target_mem_temp + '"></div>' +
            '</div></td>' +
            '<td><div class="af-cells">' +
                '<div class="af-cell"><input type="text" inputmode="numeric" autocomplete="off" class="af-in af-all-input" id="afAllCrit" data-field="critical_temp" placeholder="' + d.critical_temp + '"></div>' +
            '</div></td>' +
        '</tr>' +
        '<tr class="af-sep"><td colspan="4"></td></tr>';

    const rows = (af.items || []).map(item => {
        const info = afGpuInfo(item.index);
        const meta = [info.vram, info.subvendor].filter(Boolean).join(' · ');
        return '<tr data-gpu-row="' + item.index + '">' +
            '<td><div class="af-split">' +
                '<span><div class="af-gpu-title">GPU ' + item.index + '</div>' +
                    (info.bus ? '<div class="af-gpu-sub">' + afEsc(info.bus) + '</div>' : '') + '</span>' +
                '<span><div class="af-name-title">' + afEsc(info.model) + '</div>' +
                    (meta ? '<div class="af-name-sub">' + afEsc(meta) + '</div>' : '') + '</span>' +
                '<span>' + afModeSelectHtml(item.mode, item.index) + '</span>' +
            '</div></td>' +
            afValueTds(item, item.index) +
        '</tr>';
    }).join('');

    body.innerHTML = labelsRow + setAllRow + rows;
    afSyncSetAllRow('auto');
    bindAfTableEvents();
}

// Re-sync one row's value cells after a mode change (values stay in state,
// non-applicable inputs get blanked+disabled exactly like the Hive page)
function afSyncRow(rowKey) {
    const af = window._af;
    const tr = document.querySelector('#afTableBody tr[data-gpu-row="' + rowKey + '"]');
    if (!tr || !af) return;
    const item = rowKey === 'all' ? null : af.items.find(x => String(x.index) === String(rowKey));
    if (!item) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = '<table><tr>' + afValueTds(item, rowKey) + '</tr></table>';
    const tds = wrap.querySelectorAll('td');
    const rowTds = tr.querySelectorAll('td');
    for (let i = 0; i < tds.length; i++) {
        rowTds[i + 1].innerHTML = tds[i].innerHTML;
    }
    bindRowInputEvents(tr);
}

function afUpdateModeIcon(sel) {
    // Keep the A/S letter badge in sync with the select value
    const ico = sel.parentElement.querySelector('.af-ico');
    if (ico) {
        ico.className = 'af-ico ' + (sel.value === 'static' ? 'af-ico-s' : 'af-ico-a');
        ico.textContent = sel.value === 'static' ? 'S' : 'A';
    }
}

function bindRowInputEvents(scope) {
    scope.querySelectorAll('input.gpu-fan-static_fan, input.gpu-fan-min_fan, input.gpu-fan-max_fan, input.gpu-fan-target_temp, input.gpu-fan-target_mem_temp, input.gpu-fan-critical_temp').forEach(inp => {
        inp.addEventListener('input', () => {
            inp.value = inp.value.replace(/[^\d]/g, '');
            const item = (window._af.items || []).find(x => String(x.index) === inp.dataset.row);
            if (item) item[inp.dataset.field] = inp.value;
        });
    });
    scope.querySelectorAll('select.gpu-fan-mode').forEach(sel => {
        sel.addEventListener('change', () => {
            const rowKey = sel.dataset.row;
            if (rowKey === 'all') {
                (window._af.items || []).forEach(it => {
                    it.mode = sel.value;
                    const tr = document.querySelector('#afTableBody tr[data-gpu-row="' + it.index + '"]');
                    const s = tr && tr.querySelector('select.gpu-fan-mode');
                    if (s) {
                        s.value = sel.value;
                        afUpdateModeIcon(s);
                    }
                    afSyncRow(String(it.index));
                });
                afUpdateModeIcon(sel);
                afSyncSetAllRow(sel.value);
            } else {
                const item = (window._af.items || []).find(x => String(x.index) === rowKey);
                if (item) item.mode = sel.value;
                afUpdateModeIcon(sel);
                afSyncRow(rowKey);
            }
        });
    });
}

function bindAfTableEvents() {
    const body = document.getElementById('afTableBody');
    if (!body || !window._af) return;
    bindRowInputEvents(body);
    // The set-all row copies typed values into every GPU item at once (like Hive
    // handleCommonChange) — values land in the state even for blanked inputs
    body.querySelectorAll('.af-all-input').forEach(inp => {
        inp.addEventListener('input', () => {
            inp.value = inp.value.replace(/[^\d]/g, '');
            const field = inp.dataset.field;
            (window._af.items || []).forEach(it => { it[field] = inp.value; });
            document.querySelectorAll('#afTableBody tr[data-gpu-row]:not([data-gpu-row="all"]) input.gpu-fan-' + field).forEach(target => {
                if (!target.disabled) target.value = inp.value;
            });
        });
    });
}

// ---------------- Advanced mode: space-separated per-GPU lists ----------------

function renderAfAdvanced() {
    const af = window._af;
    if (!af) return;
    AF_ADV_FIELDS.forEach(({ id, key }) => {
        const el = document.getElementById(id);
        if (el) el.value = (af.items || []).map(it => it[key] === null || it[key] === undefined ? '' : it[key]).join(' ');
    });
    bindAfAdvancedEvents();
}

function afCaretTokenIndex(value, caret) {
    const tokens = value.split(' ');
    let pos = caret, idx = 0;
    for (let i = 0; i < tokens.length; i++) {
        if (pos <= tokens[i].length) { idx = i; break; }
        pos -= tokens[i].length + 1;
        idx = i + 1;
    }
    return { tokens, idx };
}

function updateAfCaret(input) {
    const helper = document.querySelector('.af-caret[data-caret-for="' + input.id + '"]');
    if (!helper) return;
    const af = window._af;
    const count = (af && af.items || []).length;
    const { tokens, idx } = afCaretTokenIndex(input.value, input.selectionStart || 0);
    const singleValue = tokens.length < 2;
    // Hive warns only when the token at the caret has no value while the list
    // already ends with a number ("fewer values than GPUs"); a single non-empty
    // value applies to all GPUs, so there is nothing "missed" in that case
    const nonEmptyCount = tokens.filter(t => t !== '').length;
    const warn = count > 0 && nonEmptyCount > 1 && (tokens[idx] === undefined || tokens[idx] === '') &&
        tokens.length >= 1 && tokens[tokens.length - 1] !== '' &&
        !Number.isNaN(parseInt(tokens[tokens.length - 1], 10));
    let html = '';
    if (singleValue) {
        html = count > 1 ? 'GPU 0...GPU ' + (count - 1) : 'GPU 0';
    } else {
        const info = afGpuInfo(idx);
        if (idx < count) {
            html = '<span>GPU ' + idx + '</span>' +
                (info.bus ? '<span class="af-caret-bus">' + escapeHtml(info.bus) + '</span>' : '') +
                '<span>' + escapeHtml(info.model) + (info.vram ? ' ' + escapeHtml(info.vram) : '') + '</span>';
        }
        if (warn) {
            const warnText = idx >= count ? 'Out of GPU count range' : 'GPU missed';
            html += '<span class="af-caret-warn">' + warnText + '</span>';
        }
    }
    helper.innerHTML = html;
    helper.classList.toggle('d-none', false);
}

function bindAfAdvancedEvents() {
    const af = window._af;
    if (!af) return;
    AF_ADV_FIELDS.forEach(({ id, key }) => {
        const el = document.getElementById(id);
        if (!el) return;
        // The advanced inputs are static DOM nodes rendered once - drop the
        // previous event bundle before re-binding, otherwise listeners pile up
        if (el._afHandlers) {
            el.removeEventListener('input', el._afHandlers.input);
            el.removeEventListener('focus', el._afHandlers.focus);
            el.removeEventListener('click', el._afHandlers.click);
            el.removeEventListener('keyup', el._afHandlers.keyup);
            el.removeEventListener('blur', el._afHandlers.blur);
        }
        const h = {};
        h.input = () => {
            const tokens = el.value.split(' ').map(t => t.replace(/[^\d]/g, ''));
            const nonEmpty = tokens.filter(t => t !== '');
            (window._af.items || []).forEach((it, i) => {
                if (nonEmpty.length === 1) {
                    // "150 - one value for all GPUs" (the documented Hive hint):
                    // a single typed value applies to every card
                    it[key] = nonEmpty[0];
                } else if (i < tokens.length) {
                    // per-GPU list: token index maps to GPU index; tokens beyond
                    // the GPU count are dropped (our backend rejects unknown
                    // GPU indices, the caret helper warns about them)
                    it[key] = tokens[i];
                }
            });
        };
        h.focus = () => updateAfCaret(el);
        h.click = h.focus;
        h.keyup = h.focus;
        h.blur = () => {
            const helper = document.querySelector('.af-caret[data-caret-for="' + id + '"]');
            if (helper) helper.classList.add('d-none');
        };
        el._afHandlers = h;
        el.addEventListener('input', h.input);
        el.addEventListener('focus', h.focus);
        el.addEventListener('click', h.click);
        el.addEventListener('keyup', h.keyup);
        el.addEventListener('blur', h.blur);
    });
}

// ---------------- Fans tab: live per-GPU temp + fan speed chips ----------------
// Rendered from lastStatsData on every stats fetch while the Fans tab is active.
// Styled like the Extra Fans status chips (mk-chip): temp on top, fan speed below.

function renderAfLiveChips() {
    const box = document.getElementById('afLiveChips');
    if (!box) return;
    const gpus = (lastStatsData && lastStatsData.gpus) || [];
    if (!gpus.length) { box.innerHTML = ''; return; }
    const speedColor = v => {
        const h = Math.round(130 - v * 1.3);
        return ' style="color:hsl(' + h + ',85%,70%);border-color:hsla(' + h + ',85%,60%,0.45);background:hsla(' + h + ',85%,60%,0.08);"';
    };
    box.innerHTML = gpus.map(g => {
        const idx = (g.index !== undefined && g.index !== null) ? g.index : 0;
        const info = afGpuInfo(idx);
        const title = 'GPU' + idx + (info.model ? ' · ' + info.model : '');
        const t = g.temp, f = g.fan;
        const hasT = t !== null && t !== undefined && t !== '' && !isNaN(t);
        const hasF = f !== null && f !== undefined && f !== '' && !isNaN(f);
        const fanOn = hasF && Number(f) > 0;
        return '<div class="af-live-col" title="' + afEsc(title) + '">' +
            '<span class="af-live-gpu">GPU' + idx + '</span>' +
            '<span class="mk-chip mk-temp"><i class="bi bi-thermometer-half"></i> ' + (hasT ? afEsc(t) + '&deg;C' : '&mdash;') + '</span>' +
            '<span class="mk-chip' + (fanOn ? '' : ' mk-off') + '"' + (fanOn ? speedColor(Number(f)) : '') + '><i class="bi bi-fan"></i> ' + (hasF ? afEsc(f) + '%' : '&mdash;') + '</span>' +
        '</div>';
    }).join('');
}

// ---------------- Shared: load / reset / collect / save ----------------

function afSetEnabledVisibility() {
    const on = document.getElementById('afEnabledSwitch').checked;
    if (window._af) window._af.enabled = on;
    document.getElementById('afEditorWrap').classList.toggle('d-none', !on);
}

function applyAutofanData(data) {
    afApplyState(shareAfNormalize(data));
}

function afApplyState(state) {
    window._af = state;
    window._afInitial = JSON.stringify(state);

    document.getElementById('afCriticalTempRO').value = state.critical_temp;
    document.getElementById('afCriticalAction').value = state.critical_action;
    document.getElementById('afCriticalActionAdv').value = state.critical_action;
    document.getElementById('afEnabledSwitch').checked = state.enabled;
    document.getElementById('afRebootOnError').checked = state.reboot_on_errors;
    document.getElementById('afSmartMode').checked = state.smart_mode;
    afSetEnabledVisibility();
    renderAfTable();
    renderAfAdvanced();
}

async function loadAutofan() {
    try {
        const response = await apiFetch('/api/autofan');
        const data = await response.json();
        if (response.ok && data.success) {
            window._afData = data;
            applyAutofanData(data);
        }
    } catch (e) { /* silent */ }
}

function afCollectPayload() {
    const af = window._af;
    if (!af) return null;
    const gpus = [];
    for (const it of (af.items || [])) {
        const num = v => {
            if (v === null || v === undefined || v === '') return 0;
            const n = parseInt(v, 10);
            return Number.isNaN(n) ? NaN : n;
        };
        const entry = { index: it.index, mode: it.mode };
        // Static speed is sent for every GPU: the backend stores the whole list
        // (CUSTOM_STATIC_FAN) so typed values stick even for GPUs still in auto
        const st = num(it.static_fan);
        if (it.mode === 'static') {
            if (Number.isNaN(st) || st < 1 || st > 100) {
                showToast('GPU ' + it.index + ': static fan speed must be 1-100% in Static mode.', false);
                return null;
            }
        } else if (!Number.isNaN(st) && (st < 0 || st > 100)) {
            showToast('GPU ' + it.index + ': static fan speed must be 0-100%.', false);
            return null;
        }
        entry.static = Number.isNaN(st) ? 0 : st;
        const pairs = [['min_fan', 'min', 0, 99], ['max_fan', 'max', 1, 100],
                       ['target_temp', 'target_core', 5, 120], ['target_mem_temp', 'target_mem', 10, 120],
                       ['critical_temp', 'critical', 30, 120]];
        for (const [key, out, lo, hi] of pairs) {
            const v = num(it[key]);
            if (Number.isNaN(v) || (v !== 0 && (v < lo || v > hi))) {
                showToast('GPU ' + it.index + ': ' + key.replace('_fan', ' fan').replace(/_/g, ' ') + ' must be between ' + lo + ' and ' + hi + ' (or 0 to use the global default).', false);
                return null;
            }
            entry[out] = v;
        }
        if (entry.min > 0 && entry.max > 0 && entry.min > entry.max) {
            showToast('GPU ' + it.index + ': min fan speed cannot be greater than max.', false);
            return null;
        }
        gpus.push(entry);
    }
    return {
        enabled: af.enabled ? '1' : '0',
        critical_action: document.getElementById('afCriticalAction').value,
        reboot_on_errors: document.getElementById('afRebootOnError').checked ? '1' : '0',
        smart_mode: document.getElementById('afSmartMode').checked ? '1' : '0',
        gpus: gpus
    };
}

// ---------------- Share entities with other rigs ----------------
// A three-step flow shared by the Wallets, Flight Sheets, OC Presets,
// Overclock and Fans forms: (1) pick the entities of the current form,
// (2) pick target rigs and check which entities already exist there
// (green = present, red = missing, orange = no access), (3) push with a
// live progress. All traffic goes through the /api/remote/<id>/ SSH proxy,
// so the same code works when managing a remote rig.

const SHARE_SOURCES = {
    wallets: { title: 'Share wallets',
        hint: 'Select the wallets to copy to other rigs. An existing wallet with the same address is updated, not duplicated.',
        empty: 'No wallets in the library yet.' },
    fsheets: { title: 'Share flight sheets',
        hint: 'Select the flight sheets to copy. Wallets used by the selected sheets are shared automatically when missing on the target rig. A sheet that is active on the target rig is re-applied after the update (the miner restarts).',
        empty: 'No flight sheets saved yet.' },
    presets: { title: 'Share OC presets',
        hint: 'Select the OC presets to copy. Algorithm bindings and the default flag are shared as well; an existing preset with the same name is updated.',
        empty: 'No OC presets saved yet.' },
    oc: { title: 'Share overclock settings',
        hint: 'The values currently filled in the "Set settings for all GPUs" form will be applied on the selected rigs. Empty fields are left unchanged there.',
        empty: '' },
    fans: { title: 'Share fan settings',
        hint: 'Select the fan settings to copy. AutoFan is applied per GPU; when the GPU count differs, only uniform settings can be shared.',
        empty: '' }
};

let shareCtx = null;

function shareModalEl(id) {
    return document.getElementById(id);
}

function shareModal(id) {
    return bootstrap.Modal.getOrCreateInstance(shareModalEl(id));
}

function shareOcMatchesLive(values, live) {
    // Mirrors the backend _oc_matches_live(): compare only the fields the
    // share actually carries (empty clock fields are left unchanged on apply)
    for (const k of ['core', 'lcore', 'mem', 'lmem', 'pl', 'fan']) {
        const v = String(values[k] ?? '').trim();
        if (v && v !== '0' && String(live[k] ?? '').trim() !== v) return false;
    }
    const d = String(values.delay ?? '').trim();
    if (d && d !== '0' && String(live.delay ?? '').trim() !== d) return false;
    for (const f of ['led', 'p0', 'idle', 'pill']) {
        if ((String(values[f] ?? '0') === '1') !== (String(live[f] ?? '0') === '1')) return false;
    }
    return true;
}

// Effective per-GPU AutoFan state of a raw /api/autofan payload (same
// mapping the fans tab applies; shared with the compare and push paths)
function shareAfNormalize(d) {
    const items = (d.gpus || []).map(g => ({
        index: g.index,
        mode: g.mode === 1 ? 'static' : 'auto',
        static_fan: (g.static && g.static > 0) ? g.static : AF_DEFAULTS.static_fan,
        min_fan: g.min !== null && g.min !== undefined ? g.min : (d.min_fan ? parseInt(d.min_fan, 10) || AF_DEFAULTS.min_fan : AF_DEFAULTS.min_fan),
        max_fan: g.max !== null && g.max !== undefined ? g.max : (d.max_fan ? parseInt(d.max_fan, 10) || AF_DEFAULTS.max_fan : AF_DEFAULTS.max_fan),
        target_temp: g.target_core !== null && g.target_core !== undefined ? g.target_core : (d.target_temp ? parseInt(d.target_temp, 10) || AF_DEFAULTS.target_temp : AF_DEFAULTS.target_temp),
        target_mem_temp: g.target_mem !== null && g.target_mem !== undefined ? g.target_mem : (d.target_mem_temp ? parseInt(d.target_mem_temp, 10) || AF_DEFAULTS.target_mem_temp : AF_DEFAULTS.target_mem_temp),
        critical_temp: g.critical !== null && g.critical !== undefined ? g.critical : (d.critical_temp ? parseInt(d.critical_temp, 10) || AF_DEFAULTS.critical_temp : AF_DEFAULTS.critical_temp)
    }));
    return {
        enabled: d.enabled === '1',
        critical_temp: d.critical_temp,
        critical_action: d.critical_action || '',
        reboot_on_errors: d.reboot_on_errors === '1',
        smart_mode: d.smart_mode === '1',
        no_amd: d.no_amd === '1',
        items: items
    };
}

function shareAfMatches(remoteData, srcState) {
    const remote = shareAfNormalize(remoteData || {});
    if (!!srcState.enabled !== !!remote.enabled) return false;
    if ((srcState.critical_action || '') !== (remote.critical_action || '')) return false;
    if (!!srcState.reboot_on_errors !== !!remote.reboot_on_errors) return false;
    if (!!srcState.smart_mode !== !!remote.smart_mode) return false;
    const rItems = new Map((remote.items || []).map(it => [String(it.index), it]));
    for (const it of (srcState.items || [])) {
        const r = rItems.get(String(it.index));
        if (!r) return false;
        if ((it.mode === 'static') !== (r.mode === 'static')) return false;
        if (it.mode === 'static' && (parseInt(it.static_fan, 10) || 0) !== (parseInt(r.static_fan, 10) || 0)) return false;
        for (const k of ['min_fan', 'max_fan', 'target_temp', 'target_mem_temp', 'critical_temp']) {
            if ((parseInt(it[k], 10) || 0) !== (parseInt(r[k], 10) || 0)) return false;
        }
    }
    return true;
}

function shareMknetMatches(fansData, cfg) {
    const mk = (fansData || {}).mknet;
    if (!mk || !mk.present) return false;
    const rc = mk.config || {};
    const n = v => { const x = parseInt(v, 10); return Number.isNaN(x) ? null : x; };
    if (!!rc.auto !== !!cfg.auto) return false;
    for (const k of ['target_temp', 'target_mem_temp', 'min_fan', 'max_fan']) {
        if (n(rc[k]) !== n(cfg[k])) return false;
    }
    if (!cfg.auto && n(rc.static_speed) !== n(cfg.static_speed)) return false;
    return true;
}

// Build the target-rig autofan payload from the source form state.
// Same GPU count -> 1:1 copy; otherwise uniform values are broadcast to every
// target GPU and non-uniform per-GPU values make the share impossible.
function shareBuildAutofanPayload(srcState, targetGpus) {
    const items = (srcState.items || []).filter(it => it && it.index !== undefined);
    if (!items.length) throw new Error('Source rig has no AutoFan per-GPU settings.');
    if (!targetGpus.length) throw new Error('Target rig has no NVIDIA GPUs for AutoFan.');
    const payload = {
        enabled: srcState.enabled ? '1' : '0',
        critical_action: srcState.critical_action || '',
        reboot_on_errors: srcState.reboot_on_errors ? '1' : '0',
        smart_mode: srcState.smart_mode ? '1' : '0',
        gpus: []
    };
    const entry = (it, index) => ({
        index: index,
        mode: it.mode === 'static' ? 'static' : 'auto',
        static: parseInt(it.static_fan, 10) || 0,
        min: parseInt(it.min_fan, 10) || 0,
        max: parseInt(it.max_fan, 10) || 0,
        target_core: parseInt(it.target_temp, 10) || 0,
        target_mem: parseInt(it.target_mem_temp, 10) || 0,
        critical: parseInt(it.critical_temp, 10) || 0
    });
    if (targetGpus.length === items.length) {
        payload.gpus = items.map((it, i) => entry(it, targetGpus[i].index ?? i));
        return payload;
    }
    const fields = ['mode', 'static_fan', 'min_fan', 'max_fan', 'target_temp', 'target_mem_temp', 'critical_temp'];
    const uniform = {};
    for (const f of fields) {
        const vals = items.map(it => (f === 'mode' ? it.mode : (parseInt(it[f], 10) || 0)));
        uniform[f] = (new Set(vals)).size <= 1 ? vals[0] : null;
    }
    const nonUniform = fields.filter(f => uniform[f] === null);
    if (nonUniform.length) {
        throw new Error('GPU count differs (' + items.length + ' on source, ' + targetGpus.length +
            ' on this rig) and per-GPU values are not uniform: ' + nonUniform.join(', ') + '.');
    }
    payload.gpus = targetGpus.map((g, i) => ({
        index: g.index ?? i,
        mode: uniform.mode === 'static' ? 'static' : 'auto',
        static: uniform.static_fan || 0,
        min: uniform.min_fan || 0,
        max: uniform.max_fan || 0,
        target_core: uniform.target_temp || 0,
        target_mem: uniform.target_mem_temp || 0,
        critical: uniform.critical_temp || 0
    }));
    return payload;
}

function shareBuildMknetPayload(cfg) {
    const n = (v, def) => { const x = parseInt(v, 10); return Number.isNaN(x) ? (def || 0) : x; };
    return {
        mode: cfg.auto ? 'auto' : 'static',
        target_temp: n(cfg.target_temp, 60),
        target_mem_temp: n(cfg.target_mem_temp, 90),
        min_fan: n(cfg.min_fan, 5),
        max_fan: n(cfg.max_fan, 100),
        static_speed: n(cfg.static_speed, 70)
    };
}

// API call against a target rig through the SSH proxy (same route the
// remote dashboard UI uses). Throws Error with the server's message.
async function shareApi(rig, path, method = 'GET', body = null) {
    const url = '/api/remote/' + encodeURIComponent(rig.id) + '/' + path.replace(/^\//, '');
    let resp;
    try {
        resp = await fetch(url, {
            method: method,
            headers: Object.assign({ 'X-CSRF-Token': csrfToken },
                body !== null ? { 'Content-Type': 'application/json' } : {}),
            body: body !== null ? JSON.stringify(body) : undefined
        });
    } catch (e) {
        throw new Error('network error');
    }
    if (resp.status === 401) { showLoginOverlay(); throw new Error('session expired'); }
    let data = null;
    try { data = await resp.json(); } catch (e) { /* non-JSON */ }
    if (!resp.ok || !data || data.success === false) {
        throw new Error((data && data.message) ? data.message : ('HTTP ' + resp.status));
    }
    return data;
}

async function shareCheckRig(rig, entities) {
    const res = { reachable: false, exists: false, missing: [], error: '' };
    const cache = {};
    const get = async path => (cache[path] = cache[path] || shareApi(rig, path, 'GET'));
    try {
        const missing = [];
        for (const e of entities) {
            if (e.kind === 'wallet') {
                const d = await get('api/wallets');
                const found = (d.wallets || []).some(x => x.id === e.id || x.address === e.payload.address);
                if (!found) missing.push(e.label);
            } else if (e.kind === 'fsheet') {
                const d = await get('api/fsheets');
                const found = (d.fsheets || []).some(x => x.id === e.id ||
                    String(x.name || '').toLowerCase() === String(e.payload.name || '').toLowerCase());
                if (!found) missing.push(e.label);
            } else if (e.kind === 'oc_preset') {
                const d = await get('api/oc-presets');
                const found = (d.presets || []).some(x => x.id === e.id ||
                    String(x.name || '').toLowerCase() === String(e.payload.name || '').toLowerCase());
                if (!found) missing.push(e.label);
            } else if (e.kind === 'oc_current') {
                const d = await get('api/oc-presets');
                if (!shareOcMatchesLive(e.values, d.live || {})) missing.push(e.label);
            } else if (e.kind === 'autofan') {
                const d = await get('api/autofan');
                if (!shareAfMatches(d, e.state)) missing.push(e.label);
            } else if (e.kind === 'mknet') {
                const d = await get('api/fans');
                if (!shareMknetMatches(d, e.config)) missing.push(e.label);
            }
        }
        res.reachable = true;
        res.missing = missing;
        res.exists = missing.length === 0;
    } catch (err) {
        res.reachable = false;
        res.error = err.message || 'no access';
    }
    return res;
}

// Push the selected entities to one rig. Returns the list of shared labels.
// onStep(text) reports intra-rig substeps for the progress dialog.
async function sharePushRig(rig, entities, onStep) {
    const labels = [];
    const byKind = k => entities.filter(e => e.kind === k);

    // Wallets: update by id; when the remote library already holds the same
    // address under another id, update that entry instead (no duplicates)
    const wallets = byKind('wallet');
    if (wallets.length) {
        const remote = (await shareApi(rig, 'api/wallets', 'GET')).wallets || [];
        for (const e of wallets) {
            onStep('wallet ' + e.label);
            const match = remote.find(x => x.id === e.id) ||
                remote.find(x => x.address === e.payload.address);
            await shareApi(rig, 'api/wallets/save', 'POST',
                { wallet: Object.assign({}, e.payload, { id: match ? match.id : e.payload.id }) });
            labels.push(e.label);
        }
    }

    // Flight sheets: item wallet references are resolved to addresses against
    // the source library; wallets referenced by the shared sheets are pushed
    // first when the target library does not have them yet
    const fsheets = byKind('fsheet');
    if (fsheets.length) {
        const remote = await shareApi(rig, 'api/fsheets', 'GET');
        const remoteFs = remote.fsheets || [];
        const remoteWallets = remote.wallets || [];
        const srcWallets = shareCtx.srcWallets || [];
        const knownAddr = {};
        for (const e of fsheets) {
            for (const it of e.payload.items) {
                const addr = resolveItemWallet(it, srcWallets);
                if (!addr) continue;
                it.wallet = addr;
                if (knownAddr[addr] || remoteWallets.some(x => x.address === addr)) {
                    knownAddr[addr] = true;
                    continue;
                }
                const src = srcWallets.find(x => x.address === addr);
                if (src) {
                    onStep('wallet ' + (src.name || addr));
                    await shareApi(rig, 'api/wallets/save', 'POST',
                        { wallet: { id: src.id, coin: src.coin || '', name: src.name || '', address: src.address } });
                    knownAddr[addr] = true;
                }
            }
        }
        for (const e of fsheets) {
            onStep('flight sheet ' + e.label);
            const match = remoteFs.find(x => x.id === e.id) ||
                remoteFs.find(x => String(x.name || '').toLowerCase() === String(e.payload.name || '').toLowerCase());
            await shareApi(rig, 'api/fsheets/save', 'POST',
                { fsheet: Object.assign({}, e.payload, { id: match ? match.id : '' }) });
            labels.push(e.label);
        }
    }

    // OC presets: update by id/name; the default flag is carried over
    const presets = byKind('oc_preset');
    if (presets.length) {
        const remote = (await shareApi(rig, 'api/oc-presets', 'GET')).presets || [];
        for (const e of presets) {
            onStep('preset ' + e.label);
            const match = remote.find(x => x.id === e.id) ||
                remote.find(x => String(x.name || '').toLowerCase() === String(e.payload.name || '').toLowerCase());
            const body = { name: e.payload.name, algo: e.payload.algo || '',
                           values: e.payload.values, is_default: !!e.payload.is_default };
            if (match) body.id = match.id;
            await shareApi(rig, 'api/oc-presets/save', 'POST', body);
            labels.push(e.label);
        }
    }

    // Overclock form: apply the carried values on the target rig
    for (const e of byKind('oc_current')) {
        onStep('applying overclock settings');
        await shareApi(rig, 'api/overclock', 'POST', e.payload);
        labels.push(e.label);
    }

    // AutoFan: read the target GPU list first (per-GPU payload must match it)
    for (const e of byKind('autofan')) {
        onStep('reading GPU list');
        const targetGpus = (await shareApi(rig, 'api/autofan', 'GET')).gpus || [];
        onStep('applying AutoFan settings');
        await shareApi(rig, 'api/autofan/save-all', 'POST',
            shareBuildAutofanPayload(e.state, targetGpus));
        labels.push(e.label);
    }

    // 8MK_NET controller settings
    for (const e of byKind('mknet')) {
        onStep('applying USB fan controller settings');
        await shareApi(rig, 'api/fans/mknet', 'POST', shareBuildMknetPayload(e.config));
        labels.push(e.label);
    }

    return labels;
}

// ---- Step 1: entities of the current form ----

async function openShareDialog(source) {
    const meta = SHARE_SOURCES[source];
    let entities = [];
    shareCtx = { source: source, entities: [], srcWallets: [], checks: {} };
    try {
        if (source === 'wallets') {
            const d = await (await apiFetch('/api/wallets')).json();
            shareCtx.srcWallets = d.wallets || [];
            entities = (d.wallets || []).map(w => ({
                kind: 'wallet', id: w.id,
                label: w.name || '(unnamed wallet)',
                sub: (w.coin ? w.coin + ' · ' : '') + (w.address || ''),
                payload: { id: w.id, coin: w.coin || '', name: w.name || '', address: w.address || '' }
            }));
        } else if (source === 'fsheets') {
            const d = await (await apiFetch('/api/fsheets')).json();
            shareCtx.srcWallets = d.wallets || [];
            entities = (d.fsheets || []).map(f => ({
                kind: 'fsheet', id: f.id,
                label: f.name || '(unnamed sheet)',
                sub: (f.coin ? f.coin + ' · ' : '') + ((f.items || []).length) + ' miner item(s)' +
                     (f.fav ? ' · favorite' : ''),
                payload: { id: f.id, name: f.name || '', coin: f.coin || '', fav: !!f.fav,
                           items: (f.items || []).map(it => Object.assign({}, it)) }
            }));
        } else if (source === 'presets') {
            const d = await (await apiFetch('/api/oc-presets')).json();
            entities = (d.presets || []).map(p => ({
                kind: 'oc_preset', id: p.id,
                label: p.name || '(unnamed preset)',
                subHtml: (p.is_default ? '<i class="bi bi-star-fill text-warning me-1" title="Default preset"></i>' : '') +
                         (p.algo ? escapeHtml(p.algo) + ' · ' : '') +
                         (ocSummaryHtml(p.values || {}) || '<span class="fst-italic">empty</span>'),
                payload: { id: p.id, name: p.name || '', algo: p.algo || '',
                           is_default: !!p.is_default, values: Object.assign({}, p.values || {}) }
            }));
        } else if (source === 'oc') {
            const fields = { core: 'nvAllCore', lcore: 'nvAllLcore', mem: 'nvAllMem', lmem: 'nvAllLmem',
                             pl: 'nvAllPl', fan: 'nvAllFan', delay: 'nvAllDelay' };
            const values = {};
            for (const [k, id] of Object.entries(fields)) {
                const v = (document.getElementById(id).value || '').trim();
                if (v !== '') values[k] = v;
            }
            values.led = document.getElementById('nvAllLed').checked ? '1' : '0';
            values.pill = document.getElementById('nvAllPill').checked ? '1' : '0';
            values.p0 = document.getElementById('nvAllP0').checked ? '1' : '0';
            values.idle = document.getElementById('nvAllIdle').checked ? '1' : '0';
            const payload = Object.assign({ brand: 'NVIDIA', gpu: 'all' }, values);
            entities = [{
                kind: 'oc_current', id: 'current',
                label: 'Current overclock settings (all NVIDIA GPUs)',
                subHtml: ocSummaryHtml(values) || '<span class="fst-italic">only flags/delay will be applied</span>',
                payload: payload, values: values
            }];
        } else if (source === 'fans') {
            if (!window._af) {
                showToast('Fan settings are not loaded yet. Open the fans tab and try again.', false);
                return;
            }
            const state = shareAfNormalize(shareAfStateToData(window._af));
            entities = [{
                kind: 'autofan', id: 'current',
                label: 'AutoFan settings',
                sub: (state.enabled ? 'enabled' : 'disabled') + ', ' +
                     (state.critical_action ? 'on critical: ' + state.critical_action + ' · ' : '') +
                     (state.items || []).length + ' GPU(s)',
                state: state
            }];
            try {
                const d = await (await apiFetch('/api/fans')).json();
                if (d.mknet && d.mknet.present) {
                    const c = d.mknet.config || {};
                    entities.push({
                        kind: 'mknet', id: 'current',
                        label: (d.mknet.label || 'USB fan controller') + ' settings',
                        sub: (c.auto ? 'auto' : 'static ' + c.static_speed + '%') +
                             ', target ' + c.target_temp + '°C / mem ' + c.target_mem_temp + '°C' +
                             ', min ' + c.min_fan + '%, max ' + c.max_fan + '%',
                        config: Object.assign({}, c)
                    });
                }
            } catch (e) { /* the mknet entity is simply not offered */ }
        }
    } catch (e) {
        console.error('Share: failed to load source data:', e);
        showToast('Failed to load the data for sharing.', false);
        return;
    }
    if (!entities.length) {
        showToast(meta.empty || 'Nothing to share yet.', false);
        return;
    }
    shareCtx.entities = entities;
    shareModalEl('shareSelectTitle').innerHTML =
        '<i class="bi bi-share-fill text-info me-2"></i>' + escapeHtml(meta.title);
    shareModalEl('shareSelectHint').textContent = meta.hint;
    renderShareEntities();
    shareModal('shareSelectModal').show();
}

// The fans dialog works on the UI state (window._af); wrap it into the same
// shape shareAfNormalize produces so compare/push use one representation.
function shareAfStateToData(state) {
    return {
        enabled: state.enabled ? '1' : '0',
        critical_action: state.critical_action || '',
        reboot_on_errors: state.reboot_on_errors ? '1' : '0',
        smart_mode: state.smart_mode ? '1' : '0',
        gpus: (state.items || []).map(it => ({
            index: it.index,
            mode: it.mode === 'static' ? 1 : 0,
            static: parseInt(it.static_fan, 10) || 0,
            min: parseInt(it.min_fan, 10) || 0,
            max: parseInt(it.max_fan, 10) || 0,
            target_core: parseInt(it.target_temp, 10) || 0,
            target_mem: parseInt(it.target_mem_temp, 10) || 0,
            critical: parseInt(it.critical_temp, 10) || 0
        }))
    };
}

// One selectable row of the share dialogs: [checkbox] [label + sub] [...tail]
// Built via the DOM (not innerHTML strings) so the checkbox is always a plain
// flex item — independent of the bootstrap .form-check float/negative-margin
// pairing that hid the inputs for some users.
function shareMakeRow(id, inputCls, labelText, sub, subHtml, tail) {
    const row = document.createElement('div');
    row.className = 'd-flex align-items-center gap-2 py-1 share-item';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'form-check-input ' + inputCls;
    input.id = id;
    input.checked = true;
    input.style.flexShrink = '0';
    row.appendChild(input);
    const label = document.createElement('label');
    label.className = 'form-check-label flex-grow-1 mb-0';
    label.htmlFor = id;
    const lab = document.createElement('span');
    lab.className = 'share-item-label';
    lab.textContent = labelText;
    label.appendChild(lab);
    if (subHtml || sub) {
        const subEl = document.createElement('span');
        subEl.className = 'share-item-sub d-block';
        if (subHtml) subEl.innerHTML = subHtml; else subEl.textContent = sub;
        label.appendChild(subEl);
    }
    row.appendChild(label);
    (tail || []).forEach(el => row.appendChild(el));
    return row;
}

function renderShareEntities() {
    const list = shareModalEl('shareEntitiesList');
    list.innerHTML = '';
    (shareCtx.entities || []).forEach((e, i) => {
        const row = shareMakeRow('shareEntity_' + i, 'share-entity-check',
            e.label, e.sub || '', e.subHtml || '', []);
        row.querySelector('input').dataset.idx = String(i);
        list.appendChild(row);
    });
    shareSyncEntityState();
}

function shareSyncEntityState() {
    const boxes = [...document.querySelectorAll('.share-entity-check')];
    shareUpdateParent('shareAllEntities', boxes);
    shareModalEl('shareSelectNextBtn').disabled = !boxes.some(b => b.checked);
    shareModalEl('shareEntitiesCount').textContent =
        boxes.filter(b => b.checked).length + ' of ' + boxes.length + ' selected';
}

function shareUpdateParent(parentId, boxes) {
    const parent = shareModalEl(parentId);
    if (!parent) return;
    const checked = boxes.filter(b => b.checked).length;
    parent.disabled = boxes.length === 0;
    parent.checked = boxes.length > 0 && checked === boxes.length;
    parent.indeterminate = checked > 0 && checked < boxes.length;
}

// Step 1 OK -> refresh the rig list and open the targets dialog
function shareSelectNext() {
    const selected = [...document.querySelectorAll('.share-entity-check')]
        .filter(b => b.checked).map(b => shareCtx.entities[parseInt(b.dataset.idx, 10)]);
    if (!selected.length) return;
    shareCtx.selected = selected;
    // Let the first dialog finish closing before the next one opens
    const el = shareModalEl('shareSelectModal');
    el.addEventListener('hidden.bs.modal', function h() {
        el.removeEventListener('hidden.bs.modal', h);
        openShareTargets();
    });
    shareModal('shareSelectModal').hide();
}

// ---- Step 2: target rigs + existence check ----

async function openShareTargets() {
    // Fresh rig list (the cluster state may be stale)
    try {
        const d = await (await fetch('/api/cluster/rigs')).json();
        if (d.success) clusterData = d;
    } catch (e) { /* fall back to the cached list */ }
    const rigs = ((clusterData && clusterData.rigs) || [])
        .filter(r => r.id !== currentRigId && !(currentRigId === 'self' && r.is_self))
        .sort(naturalRigCompare);
    shareCtx.rigs = rigs;
    shareCtx.checks = {};
    shareModalEl('shareTargetsTitle').innerHTML =
        '<i class="bi bi-hdd-rack text-info me-2"></i>' +
        escapeHtml(SHARE_SOURCES[shareCtx.source].title) + ' to rigs';
    shareModalEl('shareTargetsHint').textContent =
        'Select the rigs to share ' +
        (shareCtx.selected.length === 1 ? '"' + shareCtx.selected[0].label + '"' :
            shareCtx.selected.length + ' selected item(s)') + ' with, then press Check to see what is already there.';
    const list = shareModalEl('shareRigsList');
    if (!rigs.length) {
        list.innerHTML = '<div class="text-muted small py-3 text-center">No other rigs in the cluster. Add rigs on the SSH Accesses tab first.</div>';
    } else {
        rigs.forEach(r => {
            const dot = document.createElement('span');
            dot.className = 'conn-dot';
            dot.id = 'share-dot_' + r.id;
            dot.title = 'Not checked yet';
            const detail = document.createElement('span');
            detail.className = 'share-rig-detail d-none';
            detail.id = 'share-detail_' + r.id;
            detail.style.maxWidth = '40%';
            const sub = (!r.online && !r.is_self) ? 'offline' : '';
            const row = shareMakeRow('shareRig_' + r.id, 'share-rig-check',
                r.name || r.id, sub, '', [dot, detail]);
            row.dataset.rig = r.id;
            row.querySelector('input').dataset.rig = r.id;
            list.appendChild(row);
        });
    }
    shareSyncRigState();
    shareModal('shareTargetsModal').show();
}

function shareSyncRigState() {
    const boxes = [...document.querySelectorAll('.share-rig-check')];
    shareUpdateParent('shareAllRigs', boxes);
    shareModalEl('shareTargetsOkBtn').disabled = !boxes.some(b => b.checked);
}

window.shareCheckTargets = async function(btn) {
    if (!shareCtx || !shareCtx.rigs) return;
    const rigs = shareCtx.rigs;
    btn.disabled = true;
    const orig = btn.innerHTML;
    btn.innerHTML = '<i class="bi bi-arrow-repeat spin-animation"></i> Checking...';
    shareModalEl('shareTargetsOkBtn').disabled = true;
    let existCount = 0, missCount = 0, noAccess = 0;
    for (const rig of rigs) {
        const dot = shareModalEl('share-dot_' + rig.id);
        const detail = shareModalEl('share-detail_' + rig.id);
        if (dot) { dot.className = 'conn-dot conn-dot-warn'; dot.title = 'Checking...'; }
        const res = await shareCheckRig(rig, shareCtx.selected);
        shareCtx.checks[rig.id] = res;
        if (!res.reachable) {
            noAccess++;
            if (dot) { dot.className = 'conn-dot conn-dot-unknown'; dot.title = res.error || 'No access'; }
            if (detail) { detail.classList.remove('d-none'); detail.textContent = res.error || 'no access'; }
        } else if (res.exists) {
            existCount++;
            if (dot) { dot.className = 'conn-dot conn-dot-ok'; dot.title = 'All selected entities are already on this rig'; }
            if (detail) { detail.classList.remove('d-none'); detail.textContent = 'already there'; }
        } else {
            missCount++;
            if (dot) { dot.className = 'conn-dot conn-dot-fail'; dot.title = 'Missing: ' + res.missing.join(', '); }
            if (detail) {
                detail.classList.remove('d-none');
                detail.textContent = 'missing: ' + res.missing.slice(0, 3).join(', ') +
                    (res.missing.length > 3 ? ' +' + (res.missing.length - 3) : '');
            }
        }
    }
    btn.disabled = false;
    btn.innerHTML = orig;
    shareSyncRigState();
    if (rigs.length) {
        showToast('Checked ' + rigs.length + ' rig(s): ' + existCount + ' already have everything, ' +
            missCount + ' missing something, ' + noAccess + ' unreachable.',
            noAccess === 0);
    }
};

// ---- Step 3: push with progress ----

function shareTargetsConfirm() {
    const selected = [...document.querySelectorAll('.share-rig-check')]
        .filter(b => b.checked).map(b => {
            const rig = shareCtx.rigs.find(r => r.id === b.dataset.rig);
            return rig ? { rig: rig, check: shareCtx.checks[rig.id] || null } : null;
        }).filter(Boolean);
    if (!selected.length) return;
    shareCtx.targets = selected;
    shareModalEl('shareProgressLog').innerHTML = '';
    setShareProgress(0, selected.length);
    shareModalEl('shareProgressText').textContent = 'Preparing...';
    shareModalEl('shareProgressSub').textContent = '';
    const el = shareModalEl('shareTargetsModal');
    el.addEventListener('hidden.bs.modal', function h() {
        el.removeEventListener('hidden.bs.modal', h);
        shareModal('shareProgressModal').show();
        runSharePush();
    });
    shareModal('shareTargetsModal').hide();
}

function setShareProgress(done, total) {
    const pct = total ? Math.round(done * 100 / total) : 100;
    const bar = shareModalEl('shareProgressBar');
    bar.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));
}

function shareLogLine(rigName, ok, text) {
    const log = shareModalEl('shareProgressLog');
    const line = document.createElement('div');
    line.className = 'share-progress-line';
    line.innerHTML = '<i class="bi ' + (ok ? 'bi-check-circle-fill text-success' : 'bi-x-circle-fill text-danger') + '"></i>' +
        '<span class="fw-semibold">' + escapeHtml(rigName) + '</span>' +
        '<span class="text-break small">' + escapeHtml(text) + '</span>';
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
}

async function runSharePush() {
    const targets = shareCtx.targets || [];
    const total = targets.length;
    let done = 0, okCount = 0;
    for (const t of targets) {
        const rig = t.rig;
        shareModalEl('shareProgressText').textContent =
            'Syncing ' + (done + 1) + '/' + total + ' — ' + (rig.name || rig.id);
        shareModalEl('shareProgressSub').textContent = '';
        const onStep = txt => { shareModalEl('shareProgressSub').textContent = txt; };
        try {
            const labels = await sharePushRig(rig, shareCtx.selected, onStep);
            okCount++;
            shareLogLine(rig.name || rig.id, true,
                labels.length + ' item(s) shared' + (t.check && t.check.exists ? ' (was already present)' : ''));
        } catch (err) {
            shareLogLine(rig.name || rig.id, false, err.message || 'sync failed');
        }
        done++;
        setShareProgress(done, total);
    }
    shareModalEl('shareProgressText').textContent = 'Done — ' + okCount + '/' + total + ' rig(s) updated';
    shareModalEl('shareProgressSub').textContent = '';
    if (total) {
        showToast('Sharing finished: ' + okCount + ' of ' + total + ' rig(s) updated.', okCount === total);
    }
}



// ---------------- Password change ----------------

async function changePassword() {
    const current = document.getElementById('currentPasswordInput').value;
    const newPw = document.getElementById('newPasswordInput').value;
    const confirmPw = document.getElementById('confirmPasswordInput').value;
    const btn = document.getElementById('passwordSaveBtn');

    if (newPw !== confirmPw) {
        showToast('New passwords do not match.', false);
        return;
    }
    if (newPw.trim().length < 4) {
        showToast('New password must be at least 4 characters.', false);
        return;
    }

    btn.disabled = true;
    const orig = btn.innerHTML;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Saving...';
    try {
        const response = await fetch('/api/auth/password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({
                current_password: current,
                new_password: newPw.trim(),
                apply_to_cluster: document.getElementById('applyToClusterCheck').checked
            })
        });
        const data = await response.json();
        showToast(data.message || (data.success ? 'Password updated.' : 'Failed to change password.'), !!data.success);
        if (response.ok && data.success) {
            bootstrap.Modal.getInstance(document.getElementById('passwordModal')).hide();
        }
    } catch (e) {
        showToast('Network error changing password.', false);
    } finally {
        btn.disabled = false;
        btn.innerHTML = 'Update Password';
    }
}

// ---------------- Helpers ----------------

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------------- Statistics tab (HiveOS worker Stats parity) ----------------

const STATS_GPU_COLORS = ['#1993eb', '#86236d', '#00b091', '#d97b00', '#b43e5a', '#80aa19', '#2f69b7', '#9c5935', '#e377c2', '#17becf', '#bcbd22', '#7f7f7f'];
const STATS_EVENT_COLORS = { info: '#2392dc', file: '#c6ccd2', danger: '#ff3733', warning: '#ffae00', success: '#84bf40' };
const statsState = { date: null, days: 1, filter: 'all', data: null, charts: {}, detailChart: null, loading: false };

function statsTodayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function statsAddDaysStr(dateStr, n) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d + n);
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

function statsDateToTs(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d).getTime();
}

function statsTimeLabel(ts, days) {
    const d = new Date(ts * 1000);
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (days === 3) return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + ' ' + hm;
    return hm;
}

function statsFullLabel(ts) {
    const d = new Date(ts * 1000);
    return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + d.getFullYear() +
        ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function fmtHashRate(mh, withPerS) {
    // Hashrate samples are stored in MH/s (same as /api/stats total_hashrate_mh)
    const units = ['MH', 'GH', 'TH', 'PH'];
    let v = Math.abs(Number(mh) || 0), i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    const s = v >= 100 ? v.toFixed(1) : v.toFixed(2);
    return s + ' ' + units[i] + (withPerS ? '/s' : '');
}

function statsGradient(ctx, color) {
    const area = ctx.chart.chartArea;
    if (!area) return color + '22';
    const g = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    g.addColorStop(0, color + '4D');
    g.addColorStop(1, color + '0D');
    return g;
}

function statsDownsample(samples, maxPoints) {
    if (samples.length <= maxPoints) return samples;
    const step = Math.ceil(samples.length / maxPoints);
    const out = [];
    for (let i = 0; i < samples.length; i += step) out.push(samples[i]);
    if (out[out.length - 1][0] !== samples[samples.length - 1][0]) out.push(samples[samples.length - 1]);
    return out;
}

function statsBaseOptions(unitFmt, beginAtZero, tickFmt) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                callbacks: {
                    title: (items) => statsFullLabel(statsState._labelTs[items[0].dataIndex] || 0),
                    label: (ctx) => ' ' + ctx.dataset.label + ': ' + unitFmt(ctx.parsed.y)
                }
            }
        },
        scales: {
            x: {
                ticks: { color: 'rgba(198,204,210,0.55)', font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 10 },
                grid: { display: false },
                border: { color: 'rgba(198,204,210,0.18)' }
            },
            y: {
                beginAtZero: beginAtZero,
                ticks: { color: 'rgba(198,204,210,0.55)', font: { size: 10 }, callback: tickFmt },
                grid: { color: 'rgba(198,204,210,0.07)' },
                border: { display: false }
            }
        }
    };
}

function statsSeriesDatasets(samples, col) {
    let gpuCount = 0;
    samples.forEach(s => { gpuCount = Math.max(gpuCount, (s[col] || []).length); });
    const ds = [];
    for (let i = 0; i < gpuCount; i++) {
        const color = STATS_GPU_COLORS[i % STATS_GPU_COLORS.length];
        ds.push({
            label: 'GPU ' + i,
            data: samples.map(s => (s[col] || [])[i] !== undefined ? (s[col] || [])[i] : null),
            borderColor: color,
            backgroundColor: (c) => statsGradient(c, color),
            fill: true, borderWidth: 1.5, pointRadius: 0, pointHitRadius: 8, tension: 0.25, spanGaps: true
        });
    }
    return ds;
}

function statsSingleDataset(samples, col, color, label) {
    return [{
        label: label,
        data: samples.map(s => s[col]),
        borderColor: color,
        backgroundColor: (c) => statsGradient(c, color),
        fill: true, borderWidth: 1.5, pointRadius: 0, pointHitRadius: 8, tension: 0.25
    }];
}

function statsMakeChart(key, canvasId, labels, datasets, options) {
    if (statsState.charts[key]) { statsState.charts[key].destroy(); statsState.charts[key] = null; }
    const el = document.getElementById(canvasId);
    if (!el || typeof Chart === 'undefined') return;
    statsState.charts[key] = new Chart(el.getContext('2d'), { type: 'line', data: { labels: labels, datasets: datasets }, options: options });
}

function statsNoChartFallback() {
    document.querySelectorAll('#statsTabContainer .stats-chart-box').forEach(box => {
        if (!box.dataset.fallback) {
            box.dataset.fallback = '1';
            box.innerHTML = '<div class="stats-nochart">Charts unavailable: Chart.js could not be loaded</div>';
        }
    });
}

async function loadMetricsTab() {
    if (!statsState.date) statsState.date = statsTodayStr();
    if (statsState.loading) return;
    statsState.loading = true;
    try {
        const res = await apiFetch('/api/metrics/history?date=' + statsState.date + '&days=' + statsState.days);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        statsState.data = await res.json();
        renderStatsTab();
    } catch (e) {
        console.error('Metrics history load failed:', e);
    } finally {
        statsState.loading = false;
    }
}

function renderStatsTab() {
    const data = statsState.data;
    if (!data) return;
    const allSamples = data.samples || [];
    const samples = statsDownsample(allSamples, 400);
    statsState._labelTs = samples.map(s => s[0]);
    const labels = samples.map(s => statsTimeLabel(s[0], data.days));

    // Date navigation + period buttons
    document.getElementById('statsDateLabel').textContent = statsRangeLabel(data.start, data.days);
    document.getElementById('statsSeparatorDate').textContent = statsRangeLabel(statsAddDaysStr(data.start, data.days - 1), 1);
    document.getElementById('stats1dBtn').classList.toggle('active', data.days === 1);
    document.getElementById('stats3dBtn').classList.toggle('active', data.days === 3);
    document.getElementById('statsNextBtn').disabled = statsAddDaysStr(data.start, data.days - 1) >= statsTodayStr();

    // Algo titles
    const algo = data.algo || 'Hashrate';
    document.getElementById('statsHashTitle').textContent = algo;
    document.getElementById('statsHashTotalTitle').textContent = algo;

    // Current-value chips from the last raw sample
    const last = allSamples.length ? allSamples[allSamples.length - 1] : null;
    statsRenderChips('statsTempChips', last ? last[1] : [], v => v + '\u00B0');
    statsRenderChips('statsFanChips', last ? last[2] : [], v => v + '%');
    statsRenderChips('statsPowerChips', last ? last[3] : [], v => Math.round(v) + 'W');
    statsRenderChips('statsHashChips', last ? last[4] : [], v => fmtHashRate(v, true));

    // Totals + min/mean/max
    statsRenderTotals();
    const hrs = allSamples.map(s => s[6] || 0).filter(v => v > 0);
    if (hrs.length) {
        const min = Math.min.apply(null, hrs), max = Math.max.apply(null, hrs);
        const mean = hrs.reduce((a, b) => a + b, 0) / hrs.length;
        document.getElementById('statsHashMin').textContent = fmtHashRate(min, true);
        document.getElementById('statsHashMean').textContent = fmtHashRate(mean, true);
        document.getElementById('statsHashMax').textContent = fmtHashRate(max, true);
    } else {
        document.getElementById('statsHashMin').textContent = '0';
        document.getElementById('statsHashMean').textContent = '0';
        document.getElementById('statsHashMax').textContent = '0';
    }

    if (typeof Chart === 'undefined') { statsNoChartFallback(); return; }

    // Per-GPU charts
    statsMakeChart('temp', 'statsTempChart', labels, statsSeriesDatasets(samples, 1),
        statsBaseOptions(v => v + '\u00B0C', false, v => v + '\u00B0'));
    statsMakeChart('fan', 'statsFanChart', labels, statsSeriesDatasets(samples, 2),
        statsBaseOptions(v => v + '%', true, v => v + '%'));
    statsMakeChart('power', 'statsPowerChart', labels, statsSeriesDatasets(samples, 3),
        statsBaseOptions(v => v + 'W', true, v => v + 'W'));
    statsMakeChart('hashrate', 'statsHashChart', labels, statsSeriesDatasets(samples, 4),
        statsBaseOptions(v => fmtHashRate(v, false), false, v => fmtHashRate(v, false)));
    statsMakeChart('powertotal', 'statsPowerTotalChart', labels, statsSingleDataset(samples, 5, '#2392dc', 'Power'),
        statsBaseOptions(v => v + 'W', true, v => v + 'W'));
    statsMakeChart('hashtotal', 'statsHashTotalChart', labels, statsSingleDataset(samples, 6, '#00b091', algo),
        statsBaseOptions(v => fmtHashRate(v, false), false, v => fmtHashRate(v, false)));

    statsRenderActivity();
}

function statsRangeLabel(startStr, days) {
    const fmt = (s) => {
        const [y, m, d] = s.split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    };
    if (days === 1) return fmt(startStr);
    return fmt(startStr) + ' \u2013 ' + fmt(statsAddDaysStr(startStr, days - 1));
}

function statsRenderChips(containerId, values, fmt) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (!values || !values.length) {
        el.innerHTML = '<span class="text-muted small">No samples for this range yet</span>';
        return;
    }
    el.innerHTML = values.map((v, i) =>
        '<span class="stat-chip"><span class="stat-chip-val">' + escapeHtml(fmt(v)) + '</span>' +
        '<span class="stat-chip-dot" style="background:' + STATS_GPU_COLORS[i % STATS_GPU_COLORS.length] + '"></span>' +
        '<small>' + i + '</small></span>'
    ).join('');
}

function statsRenderTotals() {
    const data = statsState.data;
    const samples = data.samples || [];
    let kwh = 0;
    for (let i = 1; i < samples.length; i++) {
        const dt = samples[i][0] - samples[i - 1][0];
        // 60s sampler; bridge gaps up to 10 min (missed cycles / service restart)
        if (dt > 0 && dt <= 600) kwh += ((samples[i - 1][5] || 0) * dt) / 3600000;
    }
    const rate = Number(data.rate || 0);
    document.getElementById('statsKwhValue').innerHTML = kwh.toFixed(2) + '<small>kWh</small>';
    document.getElementById('statsRateValue').textContent = String(rate);
    document.getElementById('statsCostValue').textContent = (kwh * rate).toFixed(2);
    const last = samples.length ? samples[samples.length - 1] : null;
    document.getElementById('statsPowerTotalValue').innerHTML = last
        ? ((last[5] || 0) / 1000).toFixed(3) + '<small>kW</small>'
        : '&mdash;';
    document.getElementById('statsHashTotalValue').innerHTML = last
        ? escapeHtml(fmtHashRate(last[6] || 0, true))
        : '&mdash;';
}

function statsActivityBuckets() {
    const data = statsState.data;
    const startTs = statsDateToTs(data.start);
    const bucketMs = data.days === 3 ? 4 * 3600 * 1000 : 3600 * 1000;
    const nBuckets = Math.ceil((data.days * 86400 * 1000) / bucketMs);
    return { startTs, bucketMs, nBuckets };
}

function statsEventsForBucket(idx, events) {
    const { startTs, bucketMs } = statsActivityBuckets();
    const lvl = statsState.filter;
    return (events || []).filter(e =>
        (lvl === 'all' || e.level === lvl) &&
        Math.floor((e.ts * 1000 - startTs) / bucketMs) === idx);
}

function statsBucketRangeLabel(idx) {
    const { startTs, bucketMs } = statsActivityBuckets();
    return statsFullLabel((startTs + idx * bucketMs) / 1000) + ' \u2013 ' + statsFullLabel((startTs + (idx + 1) * bucketMs) / 1000);
}

// tooltip body lines: actual event messages of a bucket, truncated
function statsBucketTooltipLines(idx, events) {
    const evs = statsEventsForBucket(idx, events);
    if (!evs.length) return [];
    const lines = evs.slice(0, 5).map(e => {
        const msg = e.message.length > 64 ? e.message.slice(0, 61) + '\u2026' : e.message;
        return ' \u2022 ' + msg;
    });
    if (evs.length > 5) lines.push(' \u2026 +' + (evs.length - 5) + ' more (click)');
    return lines;
}

function statsActivityTooltipPlugin(events) {
    return { afterBody: (items) => statsBucketTooltipLines(items[0].dataIndex, events) };
}

function statsRenderActivity() {
    const data = statsState.data;
    if (statsState.charts.activity) { statsState.charts.activity.destroy(); statsState.charts.activity = null; }
    const canvas = document.getElementById('statsActivityChart');
    if (!canvas || typeof Chart === 'undefined') return;
    const { startTs, bucketMs, nBuckets } = statsActivityBuckets();
    const counts = {};
    Object.keys(STATS_EVENT_COLORS).forEach(lv => { counts[lv] = new Array(nBuckets).fill(0); });
    (data.events || []).forEach(e => {
        const idx = Math.floor((e.ts * 1000 - startTs) / bucketMs);
        if (idx >= 0 && idx < nBuckets && counts[e.level]) counts[e.level][idx]++;
    });
    const levels = statsState.filter === 'all' ? Object.keys(STATS_EVENT_COLORS) : [statsState.filter];
    const labels = Array.from({ length: nBuckets }, (_, i) => statsTimeLabel((startTs + i * bucketMs) / 1000, data.days));
    const datasets = levels.map(lv => ({
        label: lv,
        data: counts[lv],
        backgroundColor: STATS_EVENT_COLORS[lv],
        stack: 'events', barPercentage: 0.6, categoryPercentage: 0.9, borderWidth: 0
    }));
    const options = {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                callbacks: {
                    title: (items) => statsFullLabel((startTs + items[0].dataIndex * bucketMs) / 1000),
                    label: (ctx) => ' ' + ctx.dataset.label + ': ' + ctx.parsed.y,
                    afterBody: statsActivityTooltipPlugin(data.events).afterBody
                }
            }
        },
        onClick: (evt, els) => { if (els.length) openStatsDetail('activity', els[0].dataIndex); },
        scales: {
            x: {
                stacked: true,
                ticks: { color: 'rgba(198,204,210,0.55)', font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 10 },
                grid: { display: false },
                border: { color: 'rgba(198,204,210,0.18)' }
            },
            y: {
                stacked: true, beginAtZero: true,
                ticks: { color: 'rgba(198,204,210,0.55)', font: { size: 10 }, precision: 0 },
                grid: { color: 'rgba(198,204,210,0.07)' },
                border: { display: false }
            }
        }
    };
    statsState.charts.activity = new Chart(canvas.getContext('2d'), { type: 'bar', data: { labels: labels, datasets: datasets }, options: options });
}

function setActivityFilter(filter) {
    statsState.filter = filter || 'all';
    document.querySelectorAll('#statsActivityFilters .stats-filter-link').forEach(a => {
        a.classList.toggle('active', a.dataset.filter === statsState.filter);
    });
    if (statsState.data) statsRenderActivity();
}

function statsRenderEventList(container, events, bucketIdx) {
    let head = '';
    if (Number.isInteger(bucketIdx)) {
        head = '<div class="stats-event-bucket-bar d-flex flex-wrap align-items-center gap-2">' +
            '<span class="badge rounded-pill text-bg-secondary">' + escapeHtml(statsBucketRangeLabel(bucketIdx)) + '</span>' +
            '<a href="#" class="stats-event-showall small">Show all</a></div>';
    }
    const rows = events.length
        ? events.slice().reverse().map(e =>
            '<div class="stats-event-row">' +
            '<span class="stats-legend-dot" style="background:' + (STATS_EVENT_COLORS[e.level] || '#c6ccd2') + '"></span>' +
            '<span class="stats-event-time">' + escapeHtml(statsFullLabel(e.ts)) + '</span>' +
            '<span class="stats-event-msg">' + escapeHtml(e.message) + '</span></div>'
        ).join('')
        : '<div class="text-muted small">' + (Number.isInteger(bucketIdx) ? 'No events in this interval' : 'No events in this range') + '</div>';
    container.innerHTML = head + rows;
    const sa = container.querySelector('.stats-event-showall');
    if (sa) sa.addEventListener('click', (ev) => {
        ev.preventDefault();
        statsState.detailBucket = null;
        openStatsDetail('activity');
    });
}

function openStatsDetail(key, bucketIdx) {
    const data = statsState.data;
    if (!data || typeof Chart === 'undefined') return;
    const algo = data.algo || 'Hashrate';
    const titles = { activity: 'Activity', temp: 'TEMP', fan: 'FAN', power: 'POWER', hashrate: algo, powertotal: 'Power', hashtotal: algo + ' (total)' };
    document.getElementById('statsDetailTitle').textContent = titles[key] || 'Detail view';
    statsState.detailBucket = (key === 'activity' && Number.isInteger(bucketIdx)) ? bucketIdx : null;
    const eventsBox = document.getElementById('statsDetailEvents');
    const isActivity = key === 'activity';
    eventsBox.classList.toggle('d-none', !isActivity);
    if (isActivity) {
        const evs = (data.events || []).filter(e => statsState.filter === 'all' || e.level === statsState.filter);
        statsRenderEventList(eventsBox, statsState.detailBucket != null ? statsEventsForBucket(statsState.detailBucket, evs) : evs, statsState.detailBucket);
    }
    if (statsState.detailChart) { statsState.detailChart.destroy(); statsState.detailChart = null; }

    const samples = statsDownsample(data.samples || [], 1200);
    statsState._labelTs = samples.map(s => s[0]);
    const labels = samples.map(s => statsTimeLabel(s[0], data.days));
    let datasets, options;
    if (isActivity) {
        const { startTs, bucketMs, nBuckets } = statsActivityBuckets();
        const counts = {};
        Object.keys(STATS_EVENT_COLORS).forEach(lv => { counts[lv] = new Array(nBuckets).fill(0); });
        (data.events || []).forEach(e => {
            const idx = Math.floor((e.ts * 1000 - startTs) / bucketMs);
            if (idx >= 0 && idx < nBuckets && counts[e.level]) counts[e.level][idx]++;
        });
        const levels = statsState.filter === 'all' ? Object.keys(STATS_EVENT_COLORS) : [statsState.filter];
        const alabels = Array.from({ length: nBuckets }, (_, i) => statsTimeLabel((startTs + i * bucketMs) / 1000, data.days));
        datasets = levels.map(lv => ({
            label: lv, data: counts[lv], backgroundColor: STATS_EVENT_COLORS[lv],
            stack: 'events', barPercentage: 0.6, categoryPercentage: 0.9, borderWidth: 0
        }));
        options = {
            responsive: true, maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (ctx) => ' ' + ctx.dataset.label + ': ' + ctx.parsed.y,
                        afterBody: statsActivityTooltipPlugin(data.events).afterBody
                    }
                }
            },
            onClick: (evt, els) => {
                if (!els.length) return;
                statsState.detailBucket = els[0].dataIndex;
                const evs = (data.events || []).filter(e => statsState.filter === 'all' || e.level === statsState.filter);
                statsRenderEventList(eventsBox, statsEventsForBucket(els[0].dataIndex, evs), els[0].dataIndex);
            },
            scales: {
                x: { stacked: true, ticks: { color: 'rgba(198,204,210,0.6)', font: { size: 11 }, autoSkip: true, maxTicksLimit: 12 }, grid: { display: false } },
                y: { stacked: true, beginAtZero: true, ticks: { color: 'rgba(198,204,210,0.6)', precision: 0 }, grid: { color: 'rgba(198,204,210,0.07)' } }
            }
        };
        statsState.detailChart = new Chart(document.getElementById('statsDetailChart'), { type: 'bar', data: { labels: alabels, datasets: datasets }, options: options });
    } else {
        const cfg = {
            temp: () => [statsSeriesDatasets(samples, 1), statsBaseOptions(v => v + '\u00B0C', false, v => v + '\u00B0'), 'line'],
            fan: () => [statsSeriesDatasets(samples, 2), statsBaseOptions(v => v + '%', true, v => v + '%'), 'line'],
            power: () => [statsSeriesDatasets(samples, 3), statsBaseOptions(v => v + 'W', true, v => v + 'W'), 'line'],
            hashrate: () => [statsSeriesDatasets(samples, 4), statsBaseOptions(v => fmtHashRate(v, false), false, v => fmtHashRate(v, false)), 'line'],
            powertotal: () => [statsSingleDataset(samples, 5, '#2392dc', 'Power'), statsBaseOptions(v => v + 'W', true, v => v + 'W'), 'line'],
            hashtotal: () => [statsSingleDataset(samples, 6, '#00b091', algo), statsBaseOptions(v => fmtHashRate(v, false), false, v => fmtHashRate(v, false)), 'line']
        };
        if (!cfg[key]) return;
        const built = cfg[key]();
        datasets = built[0]; options = built[1];
        statsState.detailChart = new Chart(document.getElementById('statsDetailChart'), { type: built[2], data: { labels: labels, datasets: datasets }, options: options });
    }
    bootstrap.Modal.getOrCreateInstance(document.getElementById('statsDetailModal')).show();
}

async function exportMetricsCsv() {
    try {
        const res = await apiFetch('/api/metrics/export?date=' + statsState.date + '&days=' + statsState.days);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'metrics_' + statsState.date + '_' + statsState.days + 'd.csv';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
        showToast('CSV export failed.', false);
    }
}

function openRateEdit() {
    document.getElementById('statsRateInput').value = statsState.data ? Number(statsState.data.rate || 0) : '';
    document.getElementById('statsRateEditBlock').classList.remove('d-none');
    document.getElementById('statsRateInput').focus();
}

async function saveMetricsRate() {
    const input = document.getElementById('statsRateInput');
    const v = parseFloat(input.value);
    if (!Number.isFinite(v) || v < 0) {
        showToast('Rate must be a non-negative number.', false);
        return;
    }
    const btn = document.getElementById('statsRateSaveBtn');
    btn.disabled = true;
    try {
        const res = await apiFetch('/api/metrics/rate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify({ rate: v })
        });
        const data = await res.json().catch(() => ({}));
        showToast(data.message || (data.success ? 'Rate saved.' : 'Failed to save rate.'), !!data.success);
        if (data.success) {
            document.getElementById('statsRateEditBlock').classList.add('d-none');
            if (statsState.data) statsState.data.rate = data.rate;
            statsRenderTotals();
        }
    } catch (e) {
        showToast('Network error saving rate.', false);
    } finally {
        btn.disabled = false;
    }
}

function setStatsPeriod(days) {
    statsState.days = days;
    statsState.date = statsAddDaysStr(statsTodayStr(), -(days - 1));
    loadMetricsTab();
}

function statsShiftDate(delta) {
    statsState.date = statsAddDaysStr(statsState.date, delta * statsState.days);
    loadMetricsTab();
}

function initStatsTab() {
    document.getElementById('statsPrevBtn').addEventListener('click', () => statsShiftDate(-1));
    document.getElementById('statsNextBtn').addEventListener('click', () => statsShiftDate(1));
    document.getElementById('stats1dBtn').addEventListener('click', () => setStatsPeriod(1));
    document.getElementById('stats3dBtn').addEventListener('click', () => setStatsPeriod(3));
    document.getElementById('statsRefreshBtn').addEventListener('click', () => loadMetricsTab());
    document.getElementById('statsExportBtn').addEventListener('click', exportMetricsCsv);
    document.getElementById('statsRateEditBtn').addEventListener('click', openRateEdit);
    document.getElementById('statsRateSaveBtn').addEventListener('click', saveMetricsRate);
    document.getElementById('statsRateCancelBtn').addEventListener('click', () => {
        document.getElementById('statsRateEditBlock').classList.add('d-none');
    });
    document.querySelectorAll('#statsActivityFilters .stats-filter-link').forEach(a => {
        a.addEventListener('click', (ev) => { ev.preventDefault(); setActivityFilter(a.dataset.filter); });
    });
    document.querySelectorAll('#statsTabContainer .stats-detail-btn').forEach(b => {
        b.addEventListener('click', () => openStatsDetail(b.dataset.detail));
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStatsTab);
} else {
    initStatsTab();
}
