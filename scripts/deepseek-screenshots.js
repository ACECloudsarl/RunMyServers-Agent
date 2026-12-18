'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function screenshotType(name) {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_. -]{0,135}\.(png|jpe?g|webp)$/i.test(name)) return null;
    return types[name.split('.').at(-1).toLowerCase()];
}

async function sendScreenshot(req, res, directory, name) {
    const type = screenshotType(name);
    if (!type) return false;
    let file;
    try {
        if (await fs.realpath(directory) !== directory) return false;
        file = await fs.open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(error.code)) return false;
        throw error;
    }
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size === 0 || info.size > 20 * 1024 * 1024) return false;
        res.writeHead(200, {
            'content-type': type,
            'content-length': info.size,
            'cache-control': 'private, no-store',
            'cross-origin-resource-policy': 'same-origin',
            'content-security-policy': "default-src 'none'; sandbox",
            'x-content-type-options': 'nosniff',
        });
        if (req.method === 'HEAD') res.end();
        else await pipeline(file.createReadStream({ autoClose: false }), res);
        return true;
    } finally { await file.close(); }
}

module.exports = { screenshotType, sendScreenshot };
