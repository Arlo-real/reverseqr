// Redirect to HTTPS if crypto.subtle is not available (required for encryption)
if (!window.crypto || !window.crypto.subtle) {
  if (window.location.protocol === 'http:') {
    window.location.href = window.location.href.replace('http:', 'https:');
  } else {
    alert('Your browser does not support the Web Crypto API. Please use a modern browser.');
  }
}

let selectedFiles = []; // Will store: {name, size, file}
let sentMessages = []; // Store sent messages for history
let lastDisplayedSentMessageIndex = -1; // Track which sent messages have been displayed
let connectionCode = null;
let encryptionKey = null;
let connectedMain = false;
let ws = null;  // WebSocket connection
let wsToken = null;  // WebSocket authentication token
let dhKeyPairPending = null;  // Store DH key pair while waiting for main's key
let mainKeyResolver = null;  // Resolver for waiting on main's key
let maxFileSize = 5 * 1024 * 1024 * 1024; // Default 5GB, will be updated from server

// Fetch and display max file size on page load
async function displayMaxFileSize() {
  try {
    const response = await fetch('/api/config');
    const config = await response.json();
    maxFileSize = config.maxFileSize; // Store for validation
    const maxSizeElement = document.getElementById('maxSizeInfo');
    if (maxSizeElement && config.maxFileSizeFormatted) {
      maxSizeElement.textContent = `Maximum message size: ${config.maxFileSizeFormatted}`;
    }
  } catch (error) {
    console.error('Error fetching max file size:', error);
    const maxSizeElement = document.getElementById('maxSizeInfo');
    if (maxSizeElement) {
      maxSizeElement.textContent = 'Max size configured on server';
    }
  }
}


// Call on page load
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', displayMaxFileSize);
} else {
  displayMaxFileSize();
}

// PGP Wordlist - will be loaded from pgp-wordlist.json
let PGP_WORDLIST = null;

async function loadPGPWordlist() {
  if (PGP_WORDLIST) return; // Already loaded
  try {
    const response = await fetch('/pgp-wordlist.json');
    const data = await response.json();
    PGP_WORDLIST = data.pgp_wordlist || data;
  } catch (error) {
    console.error('Error loading PGP wordlist:', error);
  }
}

// Preload wordlist when page loads
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', loadPGPWordlist);
} else {
  loadPGPWordlist();
}

/**
 * Decode PGP words back to hex code
 * Uses simplified wordlist with one word per hex byte
 * @param {string} input - Connection code or space/dash-separated PGP words
 * @returns {string} Decoded hex code (uppercase)
 * @throws {Error} If a word is unknown or forgotten
 */
async function decodePgpIfNeeded(input) {
  const trimmed = input.toLowerCase().trim();
  
  // Check if it looks like PGP words (multiple words separated by spaces or dashes)
  const words = trimmed.split(/[\s-]+/).filter(w => w);
  
  if (words.length === 1) {
    // Single word/code, return as-is uppercase
    return trimmed.toUpperCase();
  }
  
  // Ensure wordlist is loaded
  if (!PGP_WORDLIST) {
    await loadPGPWordlist();
  }
  
  if (!PGP_WORDLIST) {
    throw new Error('Failed to load PGP wordlist');
  }
  
  // Try to decode as PGP words
  try {
    // Create reverse lookup: word -> hex byte
    const wordToHex = {};
    for (const [hex, word] of Object.entries(PGP_WORDLIST)) {
      wordToHex[word.toLowerCase()] = hex;
    }
    
    const bytes = [];
    
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const hex = wordToHex[word];
      
      if (hex === undefined) {
        // Word not found - likely forgotten or mistyped
        throw new Error(`Unknown PGP word at position ${i}: "${word}". Word was forgotten or mistyped.`);
      }
      
      bytes.push(parseInt(hex, 16));
    }
    
    // Convert bytes back to hex
    return bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  } catch (e) {
    // If it's our validation error, throw it; otherwise return original
    if (e.message.includes('Unknown PGP word')) {
      throw e;
    }
    return trimmed.toUpperCase();
  }
}

// Get code from URL if scanned
const urlParams = new URLSearchParams(window.location.search);
const scannedCode = urlParams.get('code');
if (scannedCode) {
  document.getElementById('codeInput').value = scannedCode;
  // Automatically connect when code is provided in URL
  setTimeout(() => {
    connectToMain();
  }, 500);
}

// Set up event listeners when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  // Clear and focus the code input field on page load (for fresh connections on reload)
  // But only if there's no code in the URL
  const codeInput = document.getElementById('codeInput');
  const urlParams = new URLSearchParams(window.location.search);
  const hasCodeInUrl = urlParams.has('code');
  
  if (codeInput) {
    if (!hasCodeInUrl) {
      codeInput.value = '';
      codeInput.focus();
    }
    
    // Connect on Enter key press
    codeInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        connectToMain();
      }
    });
  }
  
  // Connect button
  const connectBtn = document.getElementById('connectBtn');
  if (connectBtn) {
    connectBtn.addEventListener('click', connectToMain);
  }
  
  // Send button
  const sendBtn = document.getElementById('sendBtn');
  if (sendBtn) {
    sendBtn.addEventListener('click', sendMessage);
  }
    
  // File upload area - click to open file picker
  const fileUploadArea = document.getElementById('fileUploadArea');
  if (fileUploadArea) {
    fileUploadArea.addEventListener('click', () => {
      document.getElementById('fileInput').click();
    });
  }
  
  // File input change handler
  const fileInput = document.getElementById('fileInput');
  if (fileInput) {
    fileInput.addEventListener('change', handleFileSelect);
  }
});

// Drag and drop support
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.querySelector('.file-upload-label').style.background = '#f0f0f0';
});

document.addEventListener('dragleave', (e) => {
  e.preventDefault();
  document.querySelector('.file-upload-label').style.background = '#f8f8f8';
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  handleFileSelect({ dataTransfer: e.dataTransfer });
});

// Event delegation for file download links from main
document.addEventListener('click', function(e) {
  const link = e.target.closest('.file-download-link');
  if (link) {
    e.preventDefault();
    const filename = link.dataset.filename;
    const name = link.dataset.name;
    const iv = link.dataset.iv;
    const hash = link.dataset.hash;
    const size = parseInt(link.dataset.size) || 0;
    downloadFile(filename, name, iv, hash, size);
  }
});

function handleFileSelect(event) {
  const files = event.dataTransfer ? event.dataTransfer.files : event.target.files;
  for (let file of files) {
    if (!validateFileSize(file)) {
      continue;
    }
    if (!selectedFiles.find(f => f.name === file.name && f.size === file.size)) {
      // Store metadata only, not the full file content
      const fileMetadata = { name: file.name, size: file.size, file: file };
      selectedFiles.push(fileMetadata);
    }
  }
  renderFilesList();
}

function renderFilesList() {
  const list = document.getElementById('filesList');
  list.textContent = '';
  
  selectedFiles.forEach((file, idx) => {
    const item = document.createElement('div');
    item.className = 'file-item';
    const details = document.createElement('div');
    details.style.flex = '1';

    const filename = document.createElement('div');
    filename.textContent = `${file.name} `;
    const size = document.createElement('span');
    size.className = 'file-size';
    size.textContent = `(${formatFileSize(file.size)})`;
    filename.appendChild(size);
    details.appendChild(filename);

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'remove-file';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => removeFile(idx));
    item.append(details, removeButton);
    list.appendChild(item);
  });
}

function removeFile(idx) {
  selectedFiles.splice(idx, 1);
  renderFilesList();
}

const MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024; // 5GB in bytes (deprecated - use maxFileSize instead)

function formatFileSize(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

function escapeHtml(unsafe) {
  return unsafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function validateFileSize(file) {
  if (file.size > maxFileSize) {
    showError(`File "${file.name}" is too large. Maximum size is ${formatFileSize(maxFileSize)}. File is ${formatFileSize(file.size)}.`);
    return false;
  }
  return true;
}

// Generate ECDH key pair in browser
async function generateDHKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,  // extractable
    ['deriveBits']
  );
  return keyPair;
}

// Export public key to hex string for transmission
async function exportPublicKey(publicKey) {
  const exported = await crypto.subtle.exportKey('raw', publicKey);
  return Array.from(new Uint8Array(exported))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// Import public key from hex string
async function importPublicKey(hexString) {
  const bytes = new Uint8Array(hexString.match(/.{1,2}/g).map(b => parseInt(b, 16)));
  return await crypto.subtle.importKey(
    'raw',
    bytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
}

// Compute shared secret using ECDH
async function computeSharedSecret(privateKey, otherPublicKey) {
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: otherPublicKey },
    privateKey,
    256
  );
  return new Uint8Array(sharedBits);
}

// Derive encryption key from shared secret using HKDF
// Per RFC 5869 Section 3.1: when IKM (ECDH shared secret) is already 
// uniformly random, a zero salt is acceptable as HKDF will use a 
// hash-length string of zeros, which still provides proper extraction.
async function deriveKeyFromSharedSecret(sharedSecret) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    sharedSecret,
    { name: 'HKDF' },
    false,
    ['deriveBits']
  );
  
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),  // Zero salt - acceptable per RFC 5869 for uniformly random IKM
      info: new TextEncoder().encode('ReverseQR-Encryption-Key')
    },
    keyMaterial,
    256
  );
  
  return new Uint8Array(derivedBits);
}

// Set up WebSocket connection for real-time updates
function setupWebSocket() {
  console.log('[CONNECTOR] setupWebSocket() called');
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}`;
  console.log('[CONNECTOR] Creating WebSocket connection to:', wsUrl);
  
  ws = new WebSocket(wsUrl);
  
  ws.onopen = () => {
    console.log('[CONNECTOR WS] WebSocket opened');
    // Subscribe to session as connector with auth token
    if (connectionCode && wsToken) {
      const subscribeMsg = {
        type: 'subscribe',
        code: connectionCode,
        role: 'sender',
        token: wsToken
      };
      console.log('[CONNECTOR WS] Subscribing with:', subscribeMsg);
      ws.send(JSON.stringify(subscribeMsg));
    } else {
      console.log('[CONNECTOR WS] Cannot subscribe: connectionCode=', connectionCode, 'wsToken=', wsToken);
    }
  };
  
  ws.onmessage = async (event) => {
    try {
      const data = JSON.parse(event.data);
      console.log('[CONNECTOR WS] onmessage received:', data);
      
      if (data.type === 'initiator-key-available' && data.initiatorPublicKey) {
        // Initiator's public key is now available
        console.log('[CONNECTOR WS] Initiator key available');
        if (dhKeyPairPending && mainKeyResolver) {
          await completeKeyExchange(dhKeyPairPending, data.initiatorPublicKey);
          mainKeyResolver();
          mainKeyResolver = null;
          dhKeyPairPending = null;
        }
      } else if (data.type === 'keys-available' && data.initiatorPublicKey) {
        // Keys were already available when we subscribed
        console.log('[CONNECTOR WS] Keys available');
        if (dhKeyPairPending && mainKeyResolver) {
          await completeKeyExchange(dhKeyPairPending, data.initiatorPublicKey);
          mainKeyResolver();
          mainKeyResolver = null;
          dhKeyPairPending = null;
        }
      } else if (data.type === 'message-available' && data.sender === 'main') {
        // New message from main available, fetch it
        console.log('[CONNECTOR WS] Message available from main, fetching...');
        await fetchAndDisplayMessagesFromMain();
      } else if (data.type === 'message-available') {
        // Fallback for backward compatibility
        console.log('[CONNECTOR WS] Message available notification (no sender specified):', data);
      }
    } catch (error) {
      console.error('WebSocket message error:', error);
    }
  };
  
  ws.onclose = () => {
    console.log('WebSocket disconnected');
    // Only reconnect if we're still connected to a session
    if (connectionCode && connectedMain) {
      setTimeout(setupWebSocket, 2000);
    }
  };
  
  ws.onerror = (error) => {
    console.error('WebSocket error:', error);
  };
}

// Wait for main's public key via WebSocket
async function waitForMainPublicKey(code, dhKeyPair) {
  console.log('[CONNECTOR] waitForMainPublicKey() called with code:', code);
  return new Promise((resolve, reject) => {
    dhKeyPairPending = dhKeyPair;
    mainKeyResolver = resolve;
    
    // Set up WebSocket if not already connected
    console.log('[CONNECTOR] ws current state:', ws ? ws.readyState : 'ws is null');
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      console.log('[CONNECTOR] Setting up new WebSocket');
      setupWebSocket();
    } else {
      // Already connected, just subscribe with auth token
      console.log('[CONNECTOR] WebSocket already open, sending subscribe message');
      ws.send(JSON.stringify({
        type: 'subscribe',
        code: code,
        role: 'sender',
        token: wsToken
      }));
    }

    // Timeout after 60 seconds
    setTimeout(() => {
      if (mainKeyResolver) {
        console.log('[CONNECTOR] Timeout waiting for main public key');
        mainKeyResolver = null;
        dhKeyPairPending = null;
        reject(new Error('Timeout waiting for main public key'));
      }
    }, 60000);
  });
}

// Complete the key exchange and display security fingerprint
async function completeKeyExchange(dhKeyPair, mainPublicKeyHex) {
  try {
    console.log('completeKeyExchange: Starting with main public key hex:', mainPublicKeyHex ? 'present' : 'missing');
    
    // Import main's public key and compute shared secret
    const mainPublicKey = await importPublicKey(mainPublicKeyHex);
    const sharedSecret = await computeSharedSecret(dhKeyPair.privateKey, mainPublicKey);
    console.log('Connector: Computed shared secret via DH');

    // Derive encryption key from shared secret
    encryptionKey = await deriveKeyFromSharedSecret(sharedSecret);
    console.log('Connector: Encryption key established via DH');

    // Hash the encryption key and display as 3-word code
    const keyHash = await hashBuffer(encryptionKey);
    console.log('Connector: Key hash computed:', keyHash);
    
    const keyWords = await hashToWords(keyHash);
    console.log('Connector: Key words generated:', keyWords);
    
    const keyHashDisplay = document.getElementById('keyHashDisplay');
    console.log('keyHashDisplay element found:', !!keyHashDisplay);
    
    if (keyHashDisplay) {
      keyHashDisplay.innerHTML = `<strong>Security Fingerprint:</strong><br><span class="key-words">${keyWords}</span>`;
      keyHashDisplay.style.display = 'block';
      console.log('Security fingerprint displayed:', keyWords);
    } else {
      console.warn('keyHashDisplay element not found');
    }

    const status = document.getElementById('connectionStatus');
    if (status) {
      status.innerHTML = '<span style="color: #22543d;">Connected to main</span>';
      status.classList.add('connected');
    }
  } catch (error) {
    console.error('Error in completeKeyExchange:', error);
    throw error;
  }
}

async function connectToMain() {
  const connectBtn = document.getElementById('connectBtn');
  
  try {
    showError('');
    let code = document.getElementById('codeInput').value.trim();
    console.log('[CONNECTOR] connectToMain called with code input:', code);
    if (!code) {
      showError('Please enter a connection code');
      return;
    }

    // Disable connect button to prevent double-click
    if (connectBtn) {
      connectBtn.disabled = true;
      connectBtn.innerHTML = 'Connecting...';
    }

    // Decode PGP words if needed
    try {
      code = await decodePgpIfNeeded(code);
      console.log('[CONNECTOR] After PGP decode, code is now:', code);
    } catch (e) {
      showError(e.message);
      if (connectBtn) {
        connectBtn.disabled = false;
        connectBtn.innerHTML = 'Connect';
      }
      return;
    }

    const status = document.getElementById('connectionStatus');
    status.style.display = 'block';
    status.innerHTML = '<span>Establishing secure connection...</span>';

    // Generate our DH key pair in the browser
    const dhKeyPair = await generateDHKeyPair();
    const ourPublicKeyHex = await exportPublicKey(dhKeyPair.publicKey);
    console.log('Connector: Generated DH key pair');

    // Join the session and send our public key
    console.log('[CONNECTOR] Calling /api/session/join with code:', code, 'responderDhPublicKey present:', !!ourPublicKeyHex);
    const response = await fetch('/api/session/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, responderDhPublicKey: ourPublicKeyHex })
    });

    if (response.status === 429) {
      await showRateLimitError();
      return;
    }

    if (!response.ok) {
      const error = await response.json();
      // More specific error messages
      if (response.status === 409) {
        throw new Error('Another connector is already connected. Please ask the main to send a new code.');
      }
      throw new Error(error.error || 'Connection failed');
    }

    const data = await response.json();
    console.log('[CONNECTOR] Response from /api/session/join:', data);
    connectionCode = data.code;
    wsToken = data.wsToken;  // Store WebSocket auth token
    console.log('[CONNECTOR] Set connectionCode to:', connectionCode, 'and wsToken');

    // Set up WebSocket for real-time notifications (must happen regardless)
    console.log('[CONNECTOR] Setting up WebSocket for notifications');
    setupWebSocket();

    // If main's public key is not immediately available, wait via WebSocket
    if (!data.initiatorPublicKey) {
      status.innerHTML = '<span>Waiting for main to join...</span>';
      console.log('Connector: Waiting for main public key');
      
      // Wait for main's public key via WebSocket
      await waitForMainPublicKey(connectionCode, dhKeyPair);
    } else {
      // Main is already connected, establish key immediately
      console.log('[CONNECTOR] Main already connected, completing key exchange immediately');
      await completeKeyExchange(dhKeyPair, data.initiatorPublicKey);
    }

    // Verify key exchange completed successfully before marking as connected
    if (!encryptionKey) {
      throw new Error('Key exchange failed - encryption key not established');
    }

    connectedMain = true;
    // Hide the connection section
    document.getElementById('codeInputSection').style.display = 'none';
    // Hide the switch button after connection is established
    const switchButton = document.querySelector('.switch-button');
    if (switchButton) {
      switchButton.style.display = 'none';
    }
    // Show the message section
    document.getElementById('messageSection').style.display = 'block';
    // Clear and focus the text input
    const textInput = document.getElementById('textInput');
    if (textInput) {
      textInput.focus();
    }
    // Check for any messages from main that may have been queued
    await fetchAndDisplayMessagesFromMain();
    setTimeout(() => {
      status.style.display = 'none';
    }, 3000);
  } catch (error) {
    showError('Connection failed: ' + error.message);
    console.error(error);
    
    // Clear code input if another connector is already connected (code is invalid)
    if (error.message.includes('Another connector is already connected')) {
      const codeInput = document.getElementById('codeInput');
      if (codeInput) {
        codeInput.value = '';
        codeInput.focus();
      }
    }
    
    // Re-enable connect button on error
    const connectBtn = document.getElementById('connectBtn');
    if (connectBtn) {
      connectBtn.disabled = false;
      connectBtn.innerHTML = 'Connect';
    }
  }
}

async function encryptData(data, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV is optimal for AES-GCM per NIST
  const cipher = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv
    },
    key,
    data
  );

  // For GCM mode, the auth tag is included in the cipher
  return {
    ciphertext: new Uint8Array(cipher),
    iv: iv
  };
}

async function deriveKeyFromSecret(secret) {
  const encoder = new TextEncoder();
  const data = encoder.encode(secret);
  return await crypto.subtle.importKey(
    'raw',
    data,
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
}

async function sendMessage() {
  try {
    if (!connectedMain) {
      showError('Not connected to main');
      return;
    }

    // Verify key exchange was completed successfully
    if (!encryptionKey) {
      showError('Secure connection not established. Key exchange may have failed. Please reconnect.');
      return;
    }

    const text = document.getElementById('textInput').value;
    if (!text.trim() && selectedFiles.length === 0) {
      showError('Please enter a message or select files');
      return;
    }

    const sendBtn = document.getElementById('sendBtn');
    sendBtn.disabled = true;
    sendBtn.innerHTML = '<span class="spinner"></span><span class="spinner"></span><span class="spinner"></span> Sending...';

    // Send text message if present
    if (text) {
      const textFormData = new FormData();
      textFormData.append('code', connectionCode);
      textFormData.append('messageType', 'text');
      
      // Encrypt the text using AES-256-GCM
      const encoder = new TextEncoder();
      const textData = encoder.encode(text);
      
      // Import the encryptionKey for use with Web Crypto API
      const key = await crypto.subtle.importKey(
        'raw',
        encryptionKey,
        { name: 'AES-GCM' },
        false,
        ['encrypt']
      );
      
      const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV is optimal for AES-GCM per NIST
      const ivBase64 = arrayToBase64(iv);
      const encrypted = await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: iv
        },
        key,
        textData
      );
      
      // Send encrypted ciphertext as raw binary (no encoding)
      const ciphertextBlob = new Blob([new Uint8Array(encrypted)], { type: 'application/octet-stream' });
      
      textFormData.append('ciphertext', ciphertextBlob);
      textFormData.append('iv', ivBase64);
      textFormData.append('authTag', '');
      
      const textResponse = await fetch('/api/message/send', {
        method: 'POST',
        body: textFormData
      });

      if (textResponse.status === 429) {
        await showRateLimitError();
        return;
      }

      if (!textResponse.ok) {
        const error = await textResponse.json();
        throw new Error(error.error || 'Send text failed');
      }
    }
    
    // Send files if present
    if (selectedFiles.length > 0) {
      const key = await crypto.subtle.importKey(
        'raw',
        encryptionKey,
        { name: 'AES-GCM' },
        false,
        ['encrypt']
      );
      
      const fileIvs = [];
      const fileNames = [];
      const fileNameIvs = [];
      const encryptedBlobs = [];
      
      // Process each file: encrypt and collect metadata
      for (let fileMetadata of selectedFiles) {
        const fileBuffer = await fileMetadata.file.arrayBuffer();
        const fileUint8Array = new Uint8Array(fileBuffer);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ivBase64 = arrayToBase64(iv);
        
        // Encrypt the file name
        const fileNameKey = await crypto.subtle.importKey(
          'raw',
          encryptionKey,
          { name: 'AES-GCM' },
          false,
          ['encrypt']
        );
        const fileNameIv = crypto.getRandomValues(new Uint8Array(12));
        const fileNameIvBase64 = arrayToBase64(fileNameIv);
        const fileNameEncoder = new TextEncoder();
        const fileNameData = fileNameEncoder.encode(fileMetadata.name);
        const encryptedFileName = await crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: fileNameIv
          },
          fileNameKey,
          fileNameData
        );
        const encryptedFileNameBase64 = arrayToBase64(new Uint8Array(encryptedFileName));
        
        // Encrypt file data
        const encrypted = await crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: iv
          },
          key,
          fileUint8Array
        );
        
        fileIvs.push(ivBase64);
        fileNames.push(encryptedFileNameBase64);
        fileNameIvs.push(fileNameIvBase64);
        encryptedBlobs.push(new Uint8Array(encrypted));
      }
      
      // Build FormData with encrypted files
      const formData = new FormData();
      formData.append('code', connectionCode);
      formData.append('messageType', 'files');
      
      for (let i = 0; i < encryptedBlobs.length; i++) {
        const encryptedBlob = new Blob([encryptedBlobs[i]], { type: 'application/octet-stream' });
        const genericFilename = `encrypted_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const encryptedFile = new File(
          [encryptedBlob],
          genericFilename,
          { type: 'application/octet-stream' }
        );
        
        formData.append('files', encryptedFile);
        formData.append('fileIvs[]', fileIvs[i]);
        formData.append('fileNames[]', fileNames[i]);
        formData.append('fileNameIvs[]', fileNameIvs[i]);
      }
      
      const response = await fetch('/api/message/send', {
        method: 'POST',
        body: formData
      });

      if (response.status === 429) {
        await showRateLimitError();
        return;
      }

      if (!response.ok) {
        let errorMessage = 'Send files failed';
        try {
          const contentType = response.headers.get('content-type');
          if (contentType && contentType.includes('application/json')) {
            const error = await response.json();
            errorMessage = error.error || errorMessage;
          } else {
            errorMessage = `Server error: ${response.status} ${response.statusText}`;
          }
        } catch (parseError) {
          errorMessage = `Server error: ${response.status} ${response.statusText}`;
        }
        throw new Error(errorMessage);
      }
    }

    showSuccess('Message sent securely!');
    
    // Add to sent messages history
    if (text) {
      sentMessages.push({
        type: 'text',
        text: text,
        files: [],
        timestamp: Date.now()
      });
    }
    
    if (selectedFiles.length > 0) {
      sentMessages.push({
        type: 'files',
        text: '',
        files: selectedFiles.map(f => ({
          name: f.name,
          size: f.size
        })),
        timestamp: Date.now()
      });
    }
    
    displaySentMessages();
    
    document.getElementById('textInput').value = '';
    
    // Clear file contents from memory to free RAM, but keep hashes
    selectedFiles.forEach(f => {
      if (f.file) {
        f.file = null; // Release file reference
      }
    });
    selectedFiles = [];
    renderFilesList();

    sendBtn.disabled = false;
    sendBtn.innerHTML = 'Send Securely';
  } catch (error) {
    showError('Send failed: ' + error.message);
    document.getElementById('sendBtn').disabled = false;
    document.getElementById('sendBtn').innerHTML = 'Send Securely';
    console.error(error);
  }
}

function displaySentMessages() {
  const messagesList = document.getElementById('messagesList');
  document.getElementById('messagesSection').style.display = 'block';
  
  // Only display NEW messages that haven't been displayed yet
  for (let i = lastDisplayedSentMessageIndex + 1; i < sentMessages.length; i++) {
    const msg = sentMessages[i];
    const msgDiv = document.createElement('div');
    msgDiv.className = 'message received-message';
    
    if (msg.type === 'text' && msg.text) {
      msgDiv.innerHTML = `
        <div class="message-text">${escapeHtml(msg.text).replace(/\n/g, '<br>')}</div>
      `;
    } else if (msg.files && msg.files.length > 0) {
      const filesHtml = msg.files.map(f => `
        <div class="file-item-container">
          <span class="file-item">${escapeHtml(f.name)} <span class="file-size">(${formatFileSize(f.size)})</span></span>
        </div>
      `).join('');
      msgDiv.innerHTML = `
        <div class="message-files">${filesHtml}</div>
      `;
    }
    
    // Insert at beginning to keep newest messages at top
    messagesList.insertBefore(msgDiv, messagesList.firstChild);
    lastDisplayedSentMessageIndex = i; // Update tracking index
  }
}

let displayedMainMessageIds = new Set();

// Fetch and display messages from main
async function fetchAndDisplayMessagesFromMain() {
  console.log('[CONNECTOR] fetchAndDisplayMessagesFromMain() called');
  if (!encryptionKey) {
    console.warn('Cannot fetch messages from main: encryption key not established yet');
    return;
  }

  try {
    console.log('[CONNECTOR] Fetching from /api/message/retrieve-for-connector/', connectionCode);
    const response = await fetch(`/api/message/retrieve-for-connector/${connectionCode}`);
    console.log('[CONNECTOR] Response status:', response.status);
    
    if (response.status === 429) {
      await showRateLimitError();
      return;
    }
    
    const data = await response.json();
    console.log('[CONNECTOR] Data received:', data);

    if (data.messages && data.messages.length > 0) {
      console.log('Messages from main received:', data.messages);
      
      // Filter out already displayed messages
      const newMessages = data.messages.filter(msg => {
        const msgId = msg.timestamp || msg.data?.timestamp;
        return msgId && !displayedMainMessageIds.has(msgId);
      });
      
      if (newMessages.length > 0) {
        // Track these message IDs as displayed
        newMessages.forEach(msg => {
          const msgId = msg.timestamp || msg.data?.timestamp;
          if (msgId) displayedMainMessageIds.add(msgId);
        });
        displayMessagesFromMain(newMessages);
      }
    }
  } catch (error) {
    console.error('Error fetching messages from main:', error);
  }
}

// Display messages received from main
// Decrypt text message
async function decryptText(ciphertext, iv, encryptionKey) {
  try {
    if (!ciphertext || !iv) return '[No message content]';
    
    // ciphertext may be: base64 string, Uint8Array, or ArrayBuffer (from fetch)
    let ciphertextBuffer;
    if (typeof ciphertext === 'string') {
      // It's base64 from server, decode it
      ciphertextBuffer = base64ToArray(ciphertext);
    } else if (ciphertext instanceof ArrayBuffer) {
      // Direct binary from fetch
      ciphertextBuffer = new Uint8Array(ciphertext);
    } else if (ciphertext instanceof Uint8Array) {
      // Already binary
      ciphertextBuffer = ciphertext;
    } else {
      // Try to convert
      ciphertextBuffer = new Uint8Array(ciphertext);
    }
    const ivBuffer = base64ToArray(iv);
    
    const key = await crypto.subtle.importKey(
      'raw',
      encryptionKey,
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );
    
    const decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: ivBuffer
      },
      key,
      ciphertextBuffer
    );
    
    const decoder = new TextDecoder();
    return decoder.decode(decrypted);
  } catch (e) {
    console.error('Text decryption error:', e);
    return '[Decryption failed]';
  }
}

function hexToArray(hex) {
  const bytes = [];
  for (let i = 0; i < hex.length; i += 2) {
    bytes.push(parseInt(hex.substr(i, 2), 16));
  }
  return new Uint8Array(bytes);
}

// Decrypt binary file data
async function decryptFileData(encryptedBuffer, iv, encryptionKey) {
  try {
    if (!encryptedBuffer || !iv) return null;
    
    // encryptedBuffer may be: base64 string, Uint8Array, or ArrayBuffer
    let finalBuffer;
    if (typeof encryptedBuffer === 'string') {
      // It's base64 from server, decode it
      finalBuffer = base64ToArray(encryptedBuffer);
    } else if (encryptedBuffer instanceof ArrayBuffer) {
      // Direct binary from fetch
      finalBuffer = new Uint8Array(encryptedBuffer);
    } else if (encryptedBuffer instanceof Uint8Array) {
      // Already binary
      finalBuffer = encryptedBuffer;
    } else {
      // Try to convert
      finalBuffer = new Uint8Array(encryptedBuffer);
    }
    
    // iv is base64
    const ivBuffer = base64ToArray(iv);
    
    const key = await crypto.subtle.importKey(
      'raw',
      encryptionKey,
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );
    
    const decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: ivBuffer
      },
      key,
      finalBuffer
    );
    
    return decrypted;
  } catch (e) {
    console.error('File decryption error:', e);
    return null;
  }
}

// Download and decrypt a file sent by main
async function downloadFile(filename, originalName, iv, hash, fileSize) {
  try {
    console.log('[CONNECTOR] Downloading file:', originalName, 'Size:', fileSize);
    if (!iv) {
      showError('Missing IV for file decryption - file cannot be decrypted');
      return;
    }
    
    if (!encryptionKey) {
      showError('Encryption key not available - unable to decrypt file');
      return;
    }
    
    // Warn user if file is large (> 50MB)
    if (fileSize > 52428800) {
      const fileSizeMB = (fileSize / 1048576).toFixed(2);
      const proceed = confirm(`This file is ${fileSizeMB} MB. Downloading and decrypting large files may take a moment. Please be patient.\n\nContinue?`);
      if (!proceed) return;
    }
    
    // Fetch the encrypted file from the server
    const response = await fetch(`/api/file/download/${encodeURIComponent(filename)}`);
    
    if (response.status === 429) {
      await showRateLimitError();
      return;
    }
    
    if (!response.ok) {
      showError(`Failed to download file: ${response.statusText}`);
      return;
    }
    
    // Get the file as an array buffer
    const encryptedBuffer = await response.arrayBuffer();
    
    // Decrypt the file
    const decryptedBuffer = await decryptFileData(encryptedBuffer, iv, encryptionKey);
    if (!decryptedBuffer) {
      showError('Failed to decrypt file');
      return;
    }
    
    // Verify hash if provided
    if (hash) {
      const hashArray = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', decryptedBuffer)));
      const computedHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
      
      if (computedHash !== hash) {
        showError('Warning: Hash verification failed! The file may have been corrupted or tampered with.');
      }
    }
    
    // Create a download link for the decrypted file
    const blob = new Blob([decryptedBuffer], { type: 'application/octet-stream' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = originalName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
  } catch (error) {
    console.error('Error downloading file:', error);
    showError(`Error downloading file: ${error.message}`);
  }
}

async function displayMessagesFromMain(messages) {
  const messagesList = document.getElementById('messagesList');
  document.getElementById('messagesSection').style.display = 'block';

  for (const msgWrapper of messages) {
    // Handle both direct msg.type and msg.data.type formats
    const msg = msgWrapper.data || msgWrapper;
    const msgDiv = document.createElement('div');
    msgDiv.className = 'message received-message';

    if (msg.type === 'text') {
      // Decrypt the text message
      let decrypted = '';
      
      if (msg.ciphertextFile && msg.iv && encryptionKey) {
        // Download the encrypted file as binary
        try {
          const ciphertextBinary = await downloadEncryptedData(msg.ciphertextFile);
          decrypted = await decryptText(ciphertextBinary, msg.iv, encryptionKey);
        } catch (error) {
          console.error('Error downloading/decrypting text:', error);
          decrypted = '[Failed to download message]';
        }
      } else if (msg.ciphertext && msg.iv && encryptionKey) {
        // Fallback for old base64 format (for compatibility)
        decrypted = await decryptText(msg.ciphertext, msg.iv, encryptionKey);
      } else if (msg.text) {
        // Fallback to plain text if no encryption
        decrypted = msg.text;
      } else {
        decrypted = '[Unable to decrypt message]';
      }

      msgDiv.innerHTML = `
        <div class="message-text">${escapeHtml(decrypted).replace(/\n/g, '<br>')}</div>
      `;
    } else if (msg.type === 'files') {
      let filesHtml = '';
      if (msg.files && msg.files.length > 0) {
        filesHtml = await Promise.all(msg.files.map(async (f) => {
          let displayName = f.originalName;
          // Decrypt the file name if encrypted
          if (f.encryptedName && f.nameIv && encryptionKey) {
            displayName = await decryptText(f.encryptedName, f.nameIv, encryptionKey);
          }
          return `
            <div class="file-item-container">
              <a href="#" class="file-item file-download-link" data-filename="${escapeHtml(f.filename || '')}" data-name="${escapeHtml(displayName || '')}" data-iv="${escapeHtml(f.iv || '')}" data-hash="${escapeHtml(f.hash || '')}" data-size="${parseInt(f.size) || 0}" style="cursor: pointer;">${escapeHtml(displayName || '')} <span class="file-size">(${formatFileSize(f.size)})</span></a>
            </div>
          `;
        })).then(results => results.join(''));
      } else {
        filesHtml = '<p style="color: #999;">No files</p>';
      }
      
      msgDiv.innerHTML = `
        <div class="message-files">
          ${filesHtml}
        </div>
      `;
    }

    // Insert at the beginning to show newest messages first
    messagesList.insertBefore(msgDiv, messagesList.firstChild);
  }
}

// Download encrypted data from server as binary
async function downloadEncryptedData(filename) {
  try {
    const response = await fetch(`/api/file/download/${encodeURIComponent(filename)}`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.arrayBuffer();
  } catch (error) {
    console.error('Error downloading encrypted data:', error);
    throw error;
  }
}

function stringToHex(str) {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  return Array.from(data).map(b => b.toString(16).padStart(2, '0')).join('');
}

function arrayToBase64(arr) {
  const binary = String.fromCharCode.apply(null, arr);
  return btoa(binary);
}

function base64ToArray(base64Str) {
  const binary = atob(base64Str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function arrayToHex(arr) {
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashText(text) {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashBuffer(buffer) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashToWords(hashHex) {
  // Load EFF wordlist
  const response = await fetch('/eff_wordlist.json');
  const data = await response.json();
  const wordlist = data.eff_wordlist;
  const listLength = wordlist.length;
  
  // Convert hex hash to bytes
  const hashBytes = [];
  for (let i = 0; i < hashHex.length; i += 2) {
    hashBytes.push(parseInt(hashHex.substr(i, 2), 16));
  }
  
  // Take first 6 bytes (48 bits) of hash and split into 3 chunks
  // Each chunk is used with modulo to get wordlist index
  const words = [];
  for (let i = 0; i < 3; i++) {
    const byte1 = hashBytes[i * 2] || 0;
    const byte2 = hashBytes[i * 2 + 1] || 0;
    const twoBytes = (byte1 << 8) | byte2;
    const index = twoBytes % listLength;
    words.push(wordlist[index]);
  }
  
  return words.join(' ');
}

function showError(message) {
  const errorDiv = document.getElementById('error');
  errorDiv.textContent = message;
  errorDiv.style.display = message ? 'block' : 'none';
}

async function showRateLimitError() {
  const errorDiv = document.getElementById('error');
  
  // Fetch available images and pick one at random
  let imageSrc = '/429/Calm down you must.webp'; // fallback
  try {
    const response = await fetch('/api/429-images');
    const data = await response.json();
    if (data.images && data.images.length > 0) {
      const randomImage = data.images[Math.floor(Math.random() * data.images.length)];
      imageSrc = `/429/${encodeURIComponent(randomImage)}`;
    }
  } catch (e) {
    console.error('Failed to fetch 429 images:', e);
  }
  
  errorDiv.innerHTML = `
    <div style="text-align: center;">
      <img src="${imageSrc}" alt="Rate Limited" style="max-width: 300px; margin-bottom: 15px; border-radius: 8px;">
      <p><strong>Too Many Requests</strong></p>
      <p>You're being rate limited. Please wait a moment before trying again.</p>
    </div>
  `;
  errorDiv.style.display = 'block';
}

function showSuccess(message) {
  const successDiv = document.getElementById('success');
  successDiv.textContent = message;
  successDiv.style.display = 'block';
  setTimeout(() => {
    successDiv.style.display = 'none';
  }, 5000);
}
