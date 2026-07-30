const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const UPLOAD_PATH = process.env.UPLOAD_PATH || (process.platform === 'win32' ? path.join(__dirname, "../uploads") : "/var/www/storage/uploads");
const secret = process.env.JWT_SECRET || "default_unsafe_secret_key_change_me_in_production";
const key = crypto.createHash('sha256').update(secret).digest();

const encryptedStr = fs.readFileSync(path.join(UPLOAD_PATH, 'apps.enc'), 'utf8');
const parts = encryptedStr.split(':');
const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'hex'));
decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
let decrypted = decipher.update(parts[2], 'hex', 'utf8') + decipher.final('utf8');
console.log(JSON.stringify(JSON.parse(decrypted).apps, null, 2));
