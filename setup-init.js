// setup-init.js — All event binding for setup.html (CSP-compliant, no inline handlers)
(function () {
  'use strict';

  let apiKey = localStorage.getItem('lootops_setup_api_key') || '';

  // ── on load ──────────────────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', function () {

    // Wire up buttons
    document.getElementById('authBtn').addEventListener('click', authenticate);
    document.getElementById('formDomain').addEventListener('submit', saveDomainSettings);
    document.getElementById('formTunnel').addEventListener('submit', saveTunnelSettings);
    document.getElementById('btnTestTunnel').addEventListener('click', testTunnel);
    document.getElementById('btnAddOrigin').addEventListener('click', addOrigin);

    // Tab buttons
    document.querySelectorAll('.tab-btn[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchTab(btn.getAttribute('data-tab'));
      });
    });

    // Auto-connect if we already have a stored key, otherwise probe setup status
    if (apiKey) {
      fetchStatus();
    } else {
      fetch('/api/system/setup-status')
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data.setupCompleted) {
            var inp = document.getElementById('apiKeyInput');
            if (inp) inp.placeholder = 'Enter API key — or leave empty for first-run access';
          }
        })
        .catch(function () {});
    }
  });

  // ── helpers ──────────────────────────────────────────────────────────────────
  function showAlert(msg, isError) {
    var box = document.getElementById('alertBox');
    box.textContent = msg;
    box.className = 'alert ' + (isError ? 'error' : 'success');
    box.style.display = 'block';
    clearTimeout(box._timer);
    box._timer = setTimeout(function () { box.style.display = 'none'; }, 5000);
  }

  function switchTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
    ['tabDomain', 'tabTunnel', 'tabOrigins'].forEach(function (id) {
      document.getElementById(id).style.display = 'none';
    });

    var tabMap = { domain: 'tabDomain', tunnel: 'tabTunnel', origins: 'tabOrigins' };
    var btnMap = { domain: 'tabDomainBtn', tunnel: 'tabTunnelBtn', origins: 'tabOriginsBtn' };

    if (tabMap[tab]) document.getElementById(tabMap[tab]).style.display = 'block';
    if (btnMap[tab]) document.getElementById(btnMap[tab]).classList.add('active');
  }

  // ── authenticate (Unlock button) ─────────────────────────────────────────────
  async function authenticate() {
    var input = document.getElementById('apiKeyInput');
    apiKey = input ? input.value.trim() : '';
    var btn = document.getElementById('authBtn');
    btn.textContent = 'Connecting…';
    btn.disabled = true;
    await fetchStatus();
    btn.textContent = 'Unlock Server Setup';
    btn.disabled = false;
  }

  // ── fetchStatus ───────────────────────────────────────────────────────────────
  async function fetchStatus() {
    try {
      var res = await fetch('/api/system/setup-status', {
        headers: { 'x-api-key': apiKey }
      });
      var data = await res.json();

      if (data.success) {
        localStorage.setItem('lootops_setup_api_key', apiKey);

        document.getElementById('authSection').style.display = 'none';
        document.getElementById('setupDashboard').style.display = 'block';

        // Populate info cards
        setText('dispBackendHost', data.backendHostname || '—');
        setText('dispBaseDomain', data.baseDomain || '—');
        setText('dispCname', data.tunnel && data.tunnel.cname ? data.tunnel.cname : '—');
        setText('dispTunnelCname', data.tunnel && data.tunnel.cname ? data.tunnel.cname : '—');
        setText('dispRoutesCount', data.tunnel ? (data.tunnel.routesCount || 0) : 0);

        // Populate form fields
        setValue('inputBackendHostname', data.backendHostname || '');
        setValue('inputBaseDomain', data.baseDomain || '');
        if (data.allowedEmails && data.allowedEmails[0]) {
          setValue('inputAdminEmail', data.allowedEmails[0]);
        }

        renderOrigins(data.allowedOrigins || []);
      } else {
        showAlert('Authentication failed: ' + (data.error || 'Invalid credentials'), true);
      }
    } catch (err) {
      showAlert('Failed to connect to backend: ' + err.message, true);
    }
  }

  // ── saveDomainSettings ────────────────────────────────────────────────────────
  async function saveDomainSettings(e) {
    e.preventDefault();
    var btn = document.getElementById('saveDomainBtn');
    btn.disabled = true;
    btn.textContent = 'Saving…';

    var payload = {
      backendHostname: getValue('inputBackendHostname'),
      baseDomain: getValue('inputBaseDomain'),
      adminEmail: getValue('inputAdminEmail'),
      autoConfigureTunnel: true
    };

    try {
      var res = await fetch('/api/system/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(payload)
      });
      var data = await res.json();
      if (data.success) {
        showAlert('✨ Domain configuration and hostname saved successfully!');
        await fetchStatus();
      } else {
        showAlert(data.error || 'Failed to save domain settings', true);
      }
    } catch (err) {
      showAlert('Error: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '💾 Save Hostname & Domain Configuration';
    }
  }

  // ── saveTunnelSettings ────────────────────────────────────────────────────────
  async function saveTunnelSettings(e) {
    e.preventDefault();
    var btn = document.getElementById('saveTunnelBtn');
    btn.disabled = true;
    btn.textContent = 'Configuring Tunnel…';

    var payload = {
      tunnelName: getValue('inputTunnelName'),
      tunnelToken: getValue('inputTunnelToken'),
      autoConfigureTunnel: document.getElementById('chkAutoCreateRoutes').checked,
      backendHostname: getValue('inputBackendHostname')
    };

    try {
      var res = await fetch('/api/system/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(payload)
      });
      var data = await res.json();
      if (data.success) {
        showAlert('⚡ Cloudflare Tunnel configured & restarted successfully!');
        await fetchStatus();
      } else {
        showAlert(data.error || 'Failed to configure tunnel', true);
      }
    } catch (err) {
      showAlert('Error: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ Auto-Configure & Restart Tunnel';
    }
  }

  // ── testTunnel ────────────────────────────────────────────────────────────────
  async function testTunnel() {
    var btn = document.getElementById('btnTestTunnel');
    btn.disabled = true;
    btn.textContent = '⏳ Testing…';
    try {
      var res = await fetch('/api/system/tunnel/test', {
        headers: { 'x-api-key': apiKey }
      });
      var data = await res.json();
      if (data.success) {
        showAlert(
          '✅ Tunnel Diagnostic Passed! ' +
          'Installed: ' + (data.installed ? 'Yes' : 'No') + ' | ' +
          'Service: ' + (data.serviceRunning ? 'Running' : 'Offline') + ' | ' +
          'Routes: ' + data.routesCount + ' | ' +
          'CNAME: ' + (data.cname || '—')
        );
      } else {
        showAlert('❌ Diagnostic error: ' + (data.error || 'Unknown'), true);
      }
    } catch (err) {
      showAlert('❌ Failed to test tunnel: ' + err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 Test Tunnel Connection';
    }
  }

  // ── renderOrigins ─────────────────────────────────────────────────────────────
  function renderOrigins(origins) {
    var container = document.getElementById('originsContainer');
    container.innerHTML = '';
    if (!origins || origins.length === 0) {
      container.innerHTML = '<p class="hint">No specific URLs configured. All connections allowed.</p>';
      return;
    }
    origins.forEach(function (origin) {
      var item = document.createElement('div');
      item.className = 'origin-item';

      var span = document.createElement('span');
      span.textContent = origin;

      var btn = document.createElement('button');
      btn.textContent = 'Remove';
      btn.addEventListener('click', function () { removeOrigin(origin); });

      item.appendChild(span);
      item.appendChild(btn);
      container.appendChild(item);
    });
  }

  // ── addOrigin ─────────────────────────────────────────────────────────────────
  async function addOrigin() {
    var input = document.getElementById('inputNewOrigin');
    var origin = input.value.trim();
    if (!origin) return;

    try {
      var res = await fetch('/admin/settings/origins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ origin: origin })
      });
      var data = await res.json();
      if (data.success) {
        input.value = '';
        renderOrigins(data.allowedOrigins);
        showAlert('Origin added successfully');
      } else {
        showAlert(data.error || 'Failed to add origin', true);
      }
    } catch (err) {
      showAlert(err.message, true);
    }
  }

  // ── removeOrigin ──────────────────────────────────────────────────────────────
  async function removeOrigin(origin) {
    try {
      var res = await fetch('/admin/settings/origins', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ origin: origin })
      });
      var data = await res.json();
      if (data.success) {
        renderOrigins(data.allowedOrigins);
        showAlert('Origin removed');
      } else {
        showAlert(data.error || 'Failed to remove origin', true);
      }
    } catch (err) {
      showAlert(err.message, true);
    }
  }

  // ── DOM utils ─────────────────────────────────────────────────────────────────
  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = String(val);
  }
  function setValue(id, val) {
    var el = document.getElementById(id);
    if (el) el.value = val;
  }
  function getValue(id) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : '';
  }

})();
