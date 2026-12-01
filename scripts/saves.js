// Ren'Py style save system: paged save slots (6 per page) with scene thumbnails.
// Saves live in IndexedDB (much larger quota than localStorage); localStorage is a fallback.
// Slot keys: "1".."N" for manual saves, "auto-1".."auto-6" for rotating auto saves.
var saves = {};

saves.pageCount = 8;
saves.slotsPerPage = 6;
saves.autoCount = 6;
saves.minVersion = 21;
saves.dbName = "HatMP_saves";
saves.legacyPrefix = "HatMP_";
saves.page = 1;            // 0 = auto page, 1..pageCount = manual pages
saves.mode = "save";       // "save" | "load"
saves.renderToken = 0;
saves.dbPromise = null;

//---------------------------------------------------------------------------
// Storage
//---------------------------------------------------------------------------

saves.openDb = function () {
    if (saves.dbPromise !== null)
        return saves.dbPromise;

    saves.dbPromise = new Promise(function (resolve) {
        var request;
        try {
            if (!window.indexedDB) {
                resolve(null);
                return;
            }
            request = window.indexedDB.open(saves.dbName, 2);
        }
        catch (err) {
            console.warn("IndexedDB unavailable, using localStorage for saves.", err);
            resolve(null);
            return;
        }
        request.onupgradeneeded = function () {
            var db = request.result;
            if (!db.objectStoreNames.contains("meta"))
                db.createObjectStore("meta");
            if (!db.objectStoreNames.contains("data"))
                db.createObjectStore("data");
            if (!db.objectStoreNames.contains("settings"))
                db.createObjectStore("settings");
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () {
            console.warn("IndexedDB unavailable, using localStorage for saves.", request.error);
            resolve(null);
        };
        request.onblocked = function () { resolve(null); };
    }).then(function (db) {
        return saves.migrateLegacy(db).then(function () { return db; });
    });

    return saves.dbPromise;
};

saves.idbRequest = function (db, storeNames, mode, action) {
    return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeNames, mode);
        var result;
        action(tx, function (value) { result = value; });
        tx.oncomplete = function () { resolve(result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
    });
};

saves.lsKey = function (store, key) {
    return saves.legacyPrefix + store + "_" + key;
};

saves.getAllMeta = function () {
    return saves.openDb().then(function (db) {
        if (db === null) {
            var list = {};
            for (var i = 0; i < localStorage.length; i++) {
                var name = localStorage.key(i);
                if (name.startsWith(saves.lsKey("meta", ""))) {
                    try {
                        list[name.substring(saves.lsKey("meta", "").length)] = JSON.parse(localStorage.getItem(name));
                    }
                    catch (err) { }
                }
            }
            return list;
        }
        return saves.idbRequest(db, ["meta"], "readonly", function (tx, done) {
            var list = {};
            tx.objectStore("meta").openCursor().onsuccess = function (e) {
                var cursor = e.target.result;
                if (cursor) {
                    list[cursor.key] = cursor.value;
                    cursor.continue();
                }
                else
                    done(list);
            };
        });
    });
};

saves.getData = function (key) {
    return saves.openDb().then(function (db) {
        if (db === null)
            return localStorage.getItem(saves.lsKey("data", key));
        return saves.idbRequest(db, ["data"], "readonly", function (tx, done) {
            tx.objectStore("data").get(key).onsuccess = function (e) {
                done(e.target.result === undefined ? null : e.target.result);
            };
        });
    });
};

saves.putLocal = function (key, meta, data) {
    return saves.openDb().then(function (db) {
        if (db === null) {
            localStorage.setItem(saves.lsKey("data", key), data);
            localStorage.setItem(saves.lsKey("meta", key), JSON.stringify(meta));
            return true;
        }
        return saves.idbRequest(db, ["meta", "data"], "readwrite", function (tx, done) {
            tx.objectStore("meta").put(meta, key);
            tx.objectStore("data").put(data, key);
            done(true);
        });
    });
};

// Writes to browser storage and, when a saves folder is connected, to a file in it.
saves.put = function (key, meta, data) {
    return saves.putLocal(key, meta, data).then(function () {
        return saves.folder.write(key, meta, data).catch(function (err) {
            console.error("Unable to write save file:", err);
            saves.folder.status = "error";
        });
    }).then(function () {
        return true;
    });
};

saves.remove = function (key) {
    return saves.folder.remove(key).catch(function (err) {
        console.error("Unable to delete save file:", err);
    }).then(saves.openDb).then(function (db) {
        if (db === null) {
            localStorage.removeItem(saves.lsKey("data", key));
            localStorage.removeItem(saves.lsKey("meta", key));
            return true;
        }
        return saves.idbRequest(db, ["meta", "data"], "readwrite", function (tx, done) {
            tx.objectStore("meta").delete(key);
            tx.objectStore("data").delete(key);
            done(true);
        });
    });
};

// Copies the old 10 localStorage slots (HatMP_0..HatMP_9) into the new system once.
// Old slots 0-8 become slots 1-9, the old auto save (9) becomes auto-1.
// With IndexedDB the originals are kept as a backup; with the localStorage fallback they are moved.
saves.migrateLegacy = function (db) {
    var flag = saves.legacyPrefix + "savesMigrated";
    try {
        if (localStorage.getItem(flag) !== null)
            return Promise.resolve();
    }
    catch (err) {
        return Promise.resolve();
    }

    var chain = Promise.resolve();
    for (var i = 0; i < 10; i++) {
        (function (i) {
            var legacyName = saves.legacyPrefix + i;
            var data = localStorage.getItem(legacyName);
            if (data === null)
                return;
            var state;
            try {
                state = JSON.parse(data);
            }
            catch (err) {
                return;
            }
            var key = i === 9 ? "auto-1" : String(i + 1);
            var meta = saves.buildMeta(state, null, null);
            chain = chain.then(function () {
                if (db === null) {
                    localStorage.setItem(saves.lsKey("data", key), data);
                    localStorage.setItem(saves.lsKey("meta", key), JSON.stringify(meta));
                    localStorage.removeItem(legacyName);
                    return;
                }
                return saves.idbRequest(db, ["meta", "data"], "readwrite", function (tx) {
                    tx.objectStore("meta").put(meta, key);
                    tx.objectStore("data").put(data, key);
                });
            });
        })(i);
    }
    return chain.then(function () {
        localStorage.setItem(flag, "1");
    }).catch(function (err) {
        console.error("Save migration failed:", err);
    });
};

//---------------------------------------------------------------------------
// Save / load
//---------------------------------------------------------------------------

saves.currentRoomName = function () {
    var thisRoom = "Unknown";
    $.each(g.rooms, function (i, v) {
        if (v.roomID === g.roomID) {
            thisRoom = sc.replace(v.name);
            return false;
        }
    });
    return thisRoom;
};

saves.buildMeta = function (state, roomName, thumb) {
    return {
        savename: state.savename || "",
        saveDt: state.saveDt ? new Date(state.saveDt).toISOString() : new Date().toISOString(),
        version: state.version,
        room: roomName,
        gameDt: state.g && state.g.dt ? new Date(state.g.dt).toISOString() : null,
        thumb: thumb
    };
};

// Records the visible scene as image layers (in 1920x1080 game coordinates)
// so the slot can redraw it as a thumbnail without needing canvas access.
saves.captureScene = function () {
    var ratio = g.ratio || 1;
    var bg = $('#room-background img').first().attr('src') || null;
    var layers = [];

    $('#room-buttons').children('img').each(function () {
        var el = $(this);
        var name = el.attr('data-name') || "";
        var src = el.attr('src');
        if (!src || el.attr('data-room') === "9999" || name.startsWith("phone") || src.indexOf("/999_phone/") > -1)
            return;
        if (this.style.display === "none" || this.style.visibility === "hidden")
            return;
        layers.push([
            src,
            Math.round(parseFloat(this.style.left) / ratio) || 0,
            Math.round(parseFloat(this.style.top) / ratio) || 0,
            Math.round(parseFloat(this.style.width) / ratio) || 0,
            Math.round(parseFloat(this.style.height) / ratio) || 0,
            el.hasClass("room-zindex") ? 1 : 0
        ]);
    });
    layers.sort(function (a, b) { return a[5] - b[5]; });

    return { bg: bg, layers: layers.slice(-40) };
};

// Captures the game state, thumbnail and story percent right now (synchronously).
saves.snapshot = function () {
    var data = menu.save(" ", false);
    var meta = saves.buildMeta(g.saveState, saves.currentRoomName(), saves.captureScene());
    try { meta.storyPct = sc.mainStory.percent(); meta.story = sc.mainStory.shortText(); } catch (err) { }
    meta.edited = gv.get("iFuckedItUp") || 0;
    return { data: data, meta: meta };
};

saves.store = function (key, snap) {
    return saves.put(key, snap.meta, snap.data).then(function () {
        return true;
    }).catch(function (err) {
        if (!g.saveAlert) {
            g.saveAlert = true;
            alert("Unable to save. Your browser may be blocking the save or you're in incognito mode that doesn't allow saving.");
        }
        console.error("Save failed:", err);
        return false;
    });
};

saves.write = function (key) {
    return saves.store(key, saves.snapshot());
};

saves.autoSave = function () {
    var snap = saves.snapshot(); // taken now; the slot lookup below is asynchronous
    return saves.getAllMeta().then(function (list) {
        var target = null;
        var oldest = null;
        for (var i = 1; i <= saves.autoCount; i++) {
            var key = "auto-" + i;
            if (!list[key]) {
                target = key;
                break;
            }
            var dt = new Date(list[key].saveDt).getTime();
            if (oldest === null || dt < oldest) {
                oldest = dt;
                target = key;
            }
        }
        return saves.store(target, snap);
    });
};
saves.load = function (key) {
    return saves.getData(key).then(function (data) {
        if (data === null)
            return false;
        fame.moanAnimateStop();
        if (g.newLoad)
            char.showGameShell();
        g.newLoad = false;

        var tp = JSON.parse(data);
        var saveVersion = char.applyLoadedState(tp);
        char.finishLoadedState(saveVersion, {
            updateMap: true,
            hideExportDialog: false,
            resetPastSaves: true
        });
        return true;
    });
};

saves.exportSlot = function (key) {
    return saves.getData(key).then(function (data) {
        if (data === null)
            return;
        char.showExportDialog({
            data: data,
            saveID: key,
            showLoad: false,
            showLoadFile: false,
            showSaveFile: true,
            showExportText: true,
            showImportText: false
        });
    });
};

//---------------------------------------------------------------------------
// Saves folder (File System Access API: Chrome / Edge / Opera)
// Every slot is mirrored to "<folder>/slot-<key>.save". Browser storage stays the
// working copy, so the slot grid keeps working when the folder is unavailable.
//---------------------------------------------------------------------------

saves.folder = {
    handle: null,
    status: "none",       // "unsupported" | "none" | "prompt" | "ready" | "error"
    filePrefix: "slot-",
    fileExt: ".save"
};

saves.folder.isSupported = function () {
    return typeof window.showDirectoryPicker === "function";
};

saves.folder.fileName = function (key) {
    return saves.folder.filePrefix + key + saves.folder.fileExt;
};

saves.folder.keyFromFile = function (name) {
    if (!name.startsWith(saves.folder.filePrefix) || !name.endsWith(saves.folder.fileExt))
        return null;
    var key = name.substring(saves.folder.filePrefix.length, name.length - saves.folder.fileExt.length);
    return /^(auto-\d+|\d+)$/.test(key) ? key : null;
};

saves.folder.storeHandle = function (handle) {
    return saves.openDb().then(function (db) {
        if (db === null)
            return;
        return saves.idbRequest(db, ["settings"], "readwrite", function (tx) {
            if (handle === null)
                tx.objectStore("settings").delete("folder");
            else
                tx.objectStore("settings").put(handle, "folder");
        });
    });
};

// Restores the remembered folder. Browsers ask for permission again after a reload,
// which needs a click, so the folder may come back in the "prompt" state.
saves.folder.init = function () {
    if (!saves.folder.isSupported()) {
        saves.folder.status = "unsupported";
        return Promise.resolve();
    }
    if (saves.folder.initPromise)
        return saves.folder.initPromise;

    saves.folder.initPromise = saves.openDb().then(function (db) {
        if (db === null)
            return null;
        return saves.idbRequest(db, ["settings"], "readonly", function (tx, done) {
            tx.objectStore("settings").get("folder").onsuccess = function (e) {
                done(e.target.result || null);
            };
        });
    }).then(function (handle) {
        if (handle === null)
            return;
        saves.folder.handle = handle;
        return handle.queryPermission({ mode: "readwrite" }).then(function (state) {
            if (state === "granted") {
                saves.folder.status = "ready";
                return saves.folder.sync();
            }
            saves.folder.status = "prompt";
        });
    }).catch(function (err) {
        console.error("Unable to restore saves folder:", err);
        saves.folder.status = "error";
    });
    return saves.folder.initPromise;
};

// Must run from a click handler.
saves.folder.choose = function () {
    return window.showDirectoryPicker({ id: "hatmp-saves", mode: "readwrite" }).then(function (handle) {
        saves.folder.handle = handle;
        saves.folder.status = "ready";
        return saves.folder.storeHandle(handle).then(saves.folder.sync);
    }).catch(function (err) {
        if (err && err.name !== "AbortError")
            console.error("Unable to open saves folder:", err);
    });
};

// Must run from a click handler.
saves.folder.reconnect = function () {
    if (saves.folder.handle === null)
        return saves.folder.choose();
    return saves.folder.handle.requestPermission({ mode: "readwrite" }).then(function (state) {
        if (state !== "granted")
            return;
        saves.folder.status = "ready";
        return saves.folder.sync();
    }).catch(function (err) {
        console.error("Unable to reconnect saves folder:", err);
        saves.folder.status = "error";
    });
};

saves.folder.disconnect = function () {
    saves.folder.handle = null;
    saves.folder.status = "none";
    return saves.folder.storeHandle(null);
};

saves.folder.write = function (key, meta, data) {
    if (saves.folder.status !== "ready")
        return Promise.resolve();
    var content = JSON.stringify({ format: "HatMP-slot", key: key, meta: meta, data: data });
    return saves.folder.handle.getFileHandle(saves.folder.fileName(key), { create: true }).then(function (fileHandle) {
        return fileHandle.createWritable();
    }).then(function (writable) {
        return writable.write(content).then(function () { return writable.close(); });
    });
};

saves.folder.remove = function (key) {
    if (saves.folder.status !== "ready")
        return Promise.resolve();
    return saves.folder.handle.removeEntry(saves.folder.fileName(key)).catch(function (err) {
        if (!err || err.name !== "NotFoundError")
            throw err;
    });
};

saves.folder.readAll = function () {
    var files = {};
    var iterator = saves.folder.handle.values();
    var next = function () {
        return iterator.next().then(function (step) {
            if (step.done)
                return files;
            var entry = step.value;
            var key = entry.kind === "file" ? saves.folder.keyFromFile(entry.name) : null;
            if (key === null)
                return next();
            return entry.getFile().then(function (file) {
                return file.text();
            }).then(function (text) {
                try {
                    var parsed = JSON.parse(text);
                    if (parsed && parsed.meta && typeof parsed.data === "string")
                        files[key] = parsed;
                }
                catch (err) {
                    console.warn("Skipping unreadable save file " + entry.name);
                }
                return next();
            });
        });
    };
    return next();
};

// Two-way sync by save time: newer files are pulled into the browser,
// browser saves that are newer or missing from the folder are written out.
saves.folder.sync = function () {
    if (saves.folder.status !== "ready")
        return Promise.resolve();
    return Promise.all([saves.folder.readAll(), saves.getAllMeta()]).then(function (results) {
        var files = results[0];
        var local = results[1];
        var chain = Promise.resolve();
        var time = function (meta) {
            var t = meta ? new Date(meta.saveDt).getTime() : 0;
            return isNaN(t) ? 0 : t;
        };

        $.each(files, function (key, file) {
            if (time(file.meta) > time(local[key]))
                chain = chain.then(function () { return saves.putLocal(key, file.meta, file.data); });
        });
        $.each(local, function (key, meta) {
            if (time(meta) > time(files[key] ? files[key].meta : null)) {
                chain = chain.then(function () {
                    return saves.getData(key).then(function (data) {
                        if (data !== null)
                            return saves.folder.write(key, meta, data);
                    });
                });
            }
        });
        return chain;
    }).catch(function (err) {
        console.error("Saves folder sync failed:", err);
        saves.folder.status = "error";
    });
};

saves.folder.buildButton = function () {
    var status = saves.folder.status;
    if (status === "unsupported")
        return null;

    var btn = $('<span class="sv-tab sv-folder"></span>');
    if (status === "ready") {
        btn.text("Folder: " + saves.folder.handle.name).attr("title", "Saves are mirrored to this folder. Click to choose another folder.");
        btn.on('click', function () { saves.folder.choose().then(saves.renderScreen); });
    }
    else if (status === "prompt" || status === "error") {
        btn.addClass("sv-folder-warn").text("Reconnect folder")
            .attr("title", "Allow access to " + (saves.folder.handle ? saves.folder.handle.name : "the saves folder") + " again to keep writing save files.");
        btn.on('click', function () { saves.folder.reconnect().then(saves.renderScreen); });
    }
    else {
        btn.text("Save to folder…").attr("title", "Pick a folder; every save slot will also be written there as a file.");
        btn.on('click', function () { saves.folder.choose().then(saves.renderScreen); });
    }
    return btn;
};

//---------------------------------------------------------------------------
// Save screen UI
//---------------------------------------------------------------------------

saves.slotKeys = function (page) {
    var keys = [];
    for (var i = 1; i <= saves.slotsPerPage; i++) {
        if (page === 0)
            keys.push(i <= saves.autoCount ? "auto-" + i : null);
        else
            keys.push(String(((page - 1) * saves.slotsPerPage) + i));
    }
    return keys;
};

saves.slotLabel = function (key) {
    return key.startsWith("auto-") ? "Auto " + key.substring(5) : "Slot " + key;
};

saves.restorePage = function () {
    try {
        var stored = parseInt(localStorage.getItem(saves.legacyPrefix + "savePage"), 10);
        if (!isNaN(stored) && stored >= 0 && stored <= saves.pageCount)
            saves.page = stored;
    }
    catch (err) { }
};

saves.setPage = function (page) {
    saves.page = Math.max(0, Math.min(saves.pageCount, page));
    try {
        localStorage.setItem(saves.legacyPrefix + "savePage", String(saves.page));
    }
    catch (err) { }
    saves.renderScreen();
};

saves.formatRealDate = function (iso) {
    var dt = new Date(iso);
    if (isNaN(dt.getTime()))
        return "";
    return dt.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

saves.formatGameDate = function (iso) {
    if (!iso)
        return "";
    var dt = new Date(iso);
    if (isNaN(dt.getTime()))
        return "";
    var day = Math.floor((dt.getTime() - g.startDate.getTime()) / (1000 * 3600 * 24)) + 1;
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var hours = dt.getHours();
    var minutes = ("0" + dt.getMinutes()).slice(-2);
    var time;
    if (typeof gv !== "undefined" && gv.get("clock24") === "12")
        time = ((hours % 12) || 12) + ":" + minutes + (hours < 12 ? " AM" : " PM");
    else
        time = ("0" + hours).slice(-2) + ":" + minutes;
    return { when: days[dt.getDay()] + " " + time, day: "Day " + day };
};

saves.buildThumb = function (meta) {
    var thumb = $('<div class="sv-thumb"></div>');
    if (!meta.thumb || (!meta.thumb.bg && meta.thumb.layers.length === 0)) {
        thumb.append($('<div class="sv-thumb-empty"></div>').text(meta.room || "No preview"));
        return thumb;
    }
    var scene = $('<div class="sv-scene"></div>');
    if (meta.thumb.bg)
        scene.append($('<img alt="" decoding="async" draggable="false"/>').attr('src', meta.thumb.bg)
            .css({ left: 0, top: 0, width: "1920px", height: "1080px" }));
    $.each(meta.thumb.layers, function (i, l) {
        scene.append($('<img alt="" decoding="async" draggable="false"/>').attr('src', l[0])
            .css({ left: l[1] + "px", top: l[2] + "px", width: l[3] + "px", height: l[4] + "px" }));
    });
    thumb.append(scene);
    return thumb;
};

saves.buildCard = function (key, meta, newestKey) {
    var card = $('<div class="sv-card"></div>');
    if (key === null)
        return card.addClass("sv-card-blank");

    var isAuto = key.startsWith("auto-");
    var head = $('<div class="sv-card-head"></div>').text(saves.slotLabel(key));
    card.append(head);

    if (!meta) {
        card.addClass("sv-card-empty");
        card.append($('<div class="sv-thumb"><div class="sv-thumb-empty">Empty</div></div>'));
        card.append($('<div class="sv-card-info"></div>'));
        if (saves.mode === "save" && !isAuto) {
            card.addClass("sv-card-active").on('click', function () {
                saves.write(key).then(function () { saves.renderScreen(); });
            });
        }
        return card;
    }

    var incompatible = meta.version < saves.minVersion;
    if (key === newestKey) {
        card.addClass("sv-card-newest");
        head.append('<span class="sv-badge">NEW</span>');
    }
    if (meta.edited > 0)
        head.append($('<span class="sv-badge sv-badge-edited">EDITED</span>').attr('title', "Changed with the save editor " + meta.edited + (meta.edited === 1 ? " time" : " times")));
    card.append(saves.buildThumb(meta));

    var info = $('<div class="sv-card-info"></div>');
    info.append($('<div class="sv-card-room"></div>').text(incompatible ? "Incompatible save" : (meta.room || meta.savename)));
    var gameDate = saves.formatGameDate(meta.gameDt); if (gameDate) info.append($('<div class="sv-card-line sv-story"></div>').append($('<span></span>').text(gameDate.when)).append($('<span></span>').text(gameDate.day)));
    if (typeof meta.storyPct === "number")
        info.append($('<div class="sv-card-line sv-story"></div>').append($('<span></span>').text(meta.story || "")).append($('<span></span>').text(meta.storyPct + "%")));
    info.append($('<div class="sv-card-line sv-dim"></div>').text(saves.formatRealDate(meta.saveDt)));
    card.append(info);

    var label = saves.slotLabel(key) + " - " + (meta.room || meta.savename);
    var tools = $('<div class="sv-tools"></div>');
    tools.append($('<span class="sv-tool" title="Export Save">Export</span>').on('click', function (e) {
        e.stopPropagation();
        saves.exportSlot(key);
    }));
    if (!incompatible) {
        tools.append($('<span class="sv-tool" title="Edit Save">Edit</span>').on('click', function (e) {
            e.stopPropagation();
            saves.editSave.open(key, label);
        }));
    }
    tools.append($('<span class="sv-tool sv-tool-del" title="Delete Save">Delete</span>').on('click', function (e) {
        e.stopPropagation();
        saves.confirm("delete", key, label);
    }));
    card.append(tools);

    if (saves.mode === "load" && !incompatible) {
        card.addClass("sv-card-active").on('click', function () {
            if (g.newLoad) {
                chat(-1, 0);
                saves.load(key);
            }
            else
                saves.confirm("load", key, label);
        });
    }
    else if (saves.mode === "save" && !isAuto) {
        card.addClass("sv-card-active").on('click', function () {
            saves.confirm("replace", key, label);
        });
    }
    return card;
};

saves.confirm = function (action, key, label) {
    var config = {
        replace: { promptText: "Are you sure you wish to overwrite save: ", promptLeft: 650, image: "999_phone/save.png", cancel: "999_phone/cancel_grey.png" },
        load: { promptText: "Are you sure you wish to load: ", promptLeft: 750, image: "999_phone/load.png", cancel: "999_phone/cancel.png" },
        delete: { promptText: "Are you sure you wish to delete: ", promptLeft: 750, image: "999_phone/delete.png", cancel: "999_phone/cancel_grey.png" }
    }[action];

    phone.showSaveConfirmDialog({
        overlayName: "phone_save_verify",
        promptLeft: config.promptLeft,
        promptText: config.promptText,
        labelText: label,
        confirmName: "phone_save_" + action + "_verify_" + key,
        confirmImage: config.image,
        cancelImage: config.cancel
    });
};

saves.buildPager = function () {
    var pager = $('<div class="sv-pager"></div>');
    var addBtn = function (text, page, extraClass) {
        var btn = $('<span class="sv-page"></span>').text(text);
        if (extraClass)
            btn.addClass(extraClass);
        if (page === saves.page)
            btn.addClass("sv-page-current");
        if (page < 0 || page > saves.pageCount)
            btn.addClass("sv-page-disabled");
        else
            btn.on('click', function () { saves.setPage(page); });
        pager.append(btn);
    };

    var windowSize = 10;
    var first = Math.max(1, Math.min(saves.page - Math.floor(windowSize / 2), saves.pageCount - windowSize + 1));
    var last = Math.min(saves.pageCount, first + windowSize - 1);

    addBtn("<", saves.page - 1, "sv-page-arrow");
    addBtn("A", 0);
    if (first > 1)
        addBtn("1", 1);
    if (first > 2)
        pager.append('<span class="sv-page-gap">…</span>');
    for (var p = first; p <= last; p++)
        addBtn(String(p), p);
    if (last < saves.pageCount - 1)
        pager.append('<span class="sv-page-gap">…</span>');
    if (last < saves.pageCount)
        addBtn(String(saves.pageCount), saves.pageCount);
    addBtn(">", saves.page + 1, "sv-page-arrow");
    return pager;
};

saves.renderScreen = function () {
    var token = ++saves.renderToken;
    if (g.newLoad)
        saves.mode = "load";

    saves.folder.init().then(saves.getAllMeta).then(function (list) {
        if (token !== saves.renderToken)
            return;

        var newestKey = null;
        var newest = 0;
        $.each(list, function (key, meta) {
            var dt = new Date(meta.saveDt).getTime();
            if (dt > newest) {
                newest = dt;
                newestKey = key;
            }
        });

        $('[data-name="phone_savescreen"]').remove();
        var screen = $('<div class="sv-screen room-zindex" data-name="phone_savescreen" data-room="9999"></div>');
        screen.css('--r', g.ratio);

        var top = $('<div class="sv-top"></div>');
        var tabs = $('<div class="sv-tabs"></div>');
        if (!g.newLoad) {
            tabs.append($('<span class="sv-tab">Save</span>').toggleClass("sv-tab-current", saves.mode === "save")
                .on('click', function () { saves.mode = "save"; saves.renderScreen(); }));
        }
        tabs.append($('<span class="sv-tab">Load</span>').toggleClass("sv-tab-current", saves.mode === "load")
            .on('click', function () { saves.mode = "load"; saves.renderScreen(); }));
        top.append(tabs);
        top.append($('<div class="sv-title"></div>').text(saves.page === 0 ? "Automatic Saves" : "Page " + saves.page));
        var actions = $('<div class="sv-actions"></div>');
        actions.append(saves.folder.buildButton());
        actions.append($('<span class="sv-tab">Import</span>').on('click', function () {
            invoker.invoke(9999, "btnclick", "phone_save_import");
        }));
        top.append(actions);
        screen.append(top);

        var grid = $('<div class="sv-grid"></div>');
        $.each(saves.slotKeys(saves.page), function (i, key) {
            grid.append(saves.buildCard(key, key === null ? null : list[key], newestKey));
        });
        screen.append(grid);
        screen.append(saves.buildPager());

        $('#room-buttons').append(screen);
    }).catch(function (err) {
        console.error("Unable to read saves:", err);
    });
};

saves.isScreenOpen = function () {
    return $('[data-name="phone_savescreen"]').length > 0;
};

saves.handleKey = function (e) {
    if (!saves.isScreenOpen() || $('[data-name="phone_save_verify"]').length > 0 || $('[data-name="phone_save_edit"]').length > 0)
        return;
    if (e.key === "ArrowLeft" || e.key === "PageUp")
        saves.setPage(saves.page - 1);
    else if (e.key === "ArrowRight" || e.key === "PageDown")
        saves.setPage(saves.page + 1);
    else
        return;
    e.preventDefault();
    e.stopPropagation();
};

saves.restorePage();
document.addEventListener('keydown', saves.handleKey, true);

//---------------------------------------------------------------------------
// Save editor: full-screen editor for a stored slot.
// "Safe" fields can't break story flow. "Risky" fields are valid to change but can
// skip content or show missing art, so they sit behind a warning.
// Story/mission/system data (missions, Missy cases, dailies, trophies, rooms...) is never shown.
// Only fields the player actually changes are written. The original is copied to an
// auto slot before the edited save is stored.
//---------------------------------------------------------------------------

saves.editSave = {};
saves.editSave.fields = [];

saves.editSave.safeStats = {
    money: { label: "Money", min: 0, max: 999999999 },
    maxenergy: { label: "Max Energy", min: 1, max: 9999 },
    energy: { label: "Energy", min: 0, maxFrom: "maxenergy" },
    arousal: { label: "Arousal", min: 0, max: 100 },
    hormone: { label: "Hormone", min: 0, max: 100 },
    autohormone: { label: "Auto take hormones" },
    bladder: { label: "Bladder", min: 0, max: 9999 },
    milk: { label: "Breast Milk", min: 0, max: 9999 },
    rentOwed: { label: "Rent Owed", min: 0, max: 999999 },
    encM: { label: "Encounters: Male" },
    encF: { label: "Encounters: Female" },
    encBeast: { label: "Encounters: Beast" },
    encMyth: { label: "Encounters: Mythical" },
    slimeMonsters: { label: "Slime Monsters" },
    difficulty: { label: "Difficulty", min: 0, max: 9 },
    fightspeed: { label: "Fight Speed (ms)", min: 100, max: 10000 },
    clock24: { label: "Clock", options: ["12", "24"] }
};

saves.editSave.riskyStats = ["xdress", "chastityCounter", "dildoanal", "fingeranal", "dildooral", "receiveOralMale",
    "receiveOralFemale", "receiveAnalMale", "receiveAnalFemale", "beer", "breastSelect", "assSelect", "lipSelect",
    "analCum", "analCumDog", "analCumHorse", "analCumPig", "analCumPlant", "pussyCum", "masturbate_dick",
    "masturbate_pussy", "masturbate_vibrator", "masturbate_oral", "masturbate_finger", "masturbate_dildo", "phum",
    "transformation", "pronouns", "girlname", "castitycage", "chastityOverride", "painting", "mr_paint", "mr_poster_l",
    "mr_poster_r", "mr_bed", "mr_rug", "lipstick", "eyeliner", "makeupx", "playWithPussy", "cheatMode", "panties"];

saves.editSave.riskyBody = ["leg", "chest", "cock", "butthole", "lips", "hairLength", "hairStyle", "bodyhair", "lastHairCut",
    "fingernail", "toenail", "lipstick", "tattoo", "buttplug", "chastity", "chastitylock", "necklace", "earring",
    "bellyring", "nipplering", "nosering", "bracelets", "cumface", "cumchest", "cumbutt", "pissface", "pisschest", "pisspants"];

saves.editSave.riskyWorn = ["shoes", "socks", "pants", "panties", "bra", "shirt", "dress", "swimsuit", "pj", "pjs", "accessories", "wig"];

//cl.list (the clothing catalog) is only filled by cl.init() when a game starts or loads.
//From the title screen it's empty, so build a copy with cl.init() and put everything back.
saves.editSave.clothesCatalog = function () {
    if (cl.list.length > 0)
        return cl.list;
    var keep = { c: cl.c, saveOutfit: cl.saveOutfit, list: cl.list };
    cl.init();
    var catalog = cl.list;
    cl.c = keep.c;
    cl.saveOutfit = keep.saveOutfit;
    cl.list = keep.list;
    return catalog;
};

saves.editSave.isOpen = function () {
    return $('[data-name="phone_save_edit"]').length > 0;
};

saves.editSave.close = function () {
    $('[data-name="phone_save_edit"]').remove();
};

saves.editSave.open = function (key, label) {
    saves.getData(key).then(function (data) {
        if (data === null)
            return;
        var state;
        try {
            state = JSON.parse(data);
        }
        catch (err) {
            g.popUpNotice("This save can't be read, so it can't be edited.");
            return;
        }
        saves.editSave.render(key, label, state, data);
    });
};

saves.editSave.findBy = function (list, prop, value) {
    if (!Array.isArray(list))
        return null;
    for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i][prop] === value)
            return list[i];
    }
    return null;
};

//Adds a field. f: { section, group, label, type: num|bool|text|select, get(state), set(state, v), min, max, maxFrom, options, nullable, name }
saves.editSave.add = function (f) {
    f.id = saves.editSave.fields.length;
    saves.editSave.fields.push(f);
};

//Picks the input type from the current value: number, true/false, or text (empty text = null).
saves.editSave.addAuto = function (section, group, label, obj, prop, opts) {
    var v = obj[prop];
    var f = $.extend({
        section: section,
        group: group,
        label: label,
        get: function () { return obj[prop]; },
        set: function (s, nv) { obj[prop] = nv; }
    }, opts || {});
    if (typeof v === "number")
        f.type = "num";
    else if (typeof v === "boolean")
        f.type = "bool";
    else if (typeof v === "string" || v === null) {
        f.type = f.options ? "select" : "text";
        f.nullable = true;
    }
    else
        return;
    if (f.type === "num" && f.min === undefined) {
        f.min = -999999999;
        f.max = 999999999;
    }
    saves.editSave.add(f);
};

saves.editSave.buildFields = function (state) {
    var es = saves.editSave;
    es.fields = [];
    var gvList = state.gv && state.gv.gv ? state.gv.gv : [];
    var savedLevels = state.gv && state.gv.levels ? state.gv.levels : [];
    var cur = state.cl && state.cl.current ? state.cl.current : null;
    var chars = state.sc && state.sc.char ? state.sc.char : [];

    //------------------------------ SAFE ------------------------------
    if (typeof state.savename === "string") {
        es.add({
            section: "safe", group: "General", label: "Save name", type: "text",
            get: function () { return state.savename; },
            set: function (s, v) { s.savename = v; }
        });
    }

    $.each(sc.char, function (i, c) {
        if (!c.setName && c.name !== "me")
            return;
        var saved = es.findBy(chars, "name", c.name);
        if (saved === null || typeof saved.display !== "string")
            return;
        es.add({
            section: "safe", group: "Names", label: c.name === "me" ? "Your name" : saved.display + " (" + c.name + ")",
            type: "text", name: true,
            get: function () { return saved.display; },
            set: function (s, v) { saved.display = v; }
        });
    });

    $.each(es.safeStats, function (n, cfg) {
        var entry = es.findBy(gvList, "n", n);
        if (entry !== null)
            es.addAuto("safe", "Stats", cfg.label, entry, "t", { min: cfg.min, max: cfg.max, maxFrom: cfg.maxFrom, options: cfg.options, statName: n });
    });

    $.each(levels.st, function (i, v) {
        if (v.display && v.n !== "cheer" && savedLevels[i] && typeof savedLevels[i].l === "number") {
            es.add({
                section: "safe", group: "Levels", label: v.d, type: "num", min: 0, max: v.cap,
                get: function () { return savedLevels[i].l; },
                set: function (s, nv) { savedLevels[i].l = nv; savedLevels[i].c = 0; }
            });
        }
    });

    if (cur !== null) {
        var looks = [
            { p: "makeup", label: "Makeup", options: cl.makeup.map(function (m) { return m.name; }) },
            { p: "eyes", label: "Eye color", options: cl.eyes.map(function (m) { return m.name; }) },
            { p: "hairColor", label: "Hair color", options: cl.hairColor.map(function (m) { return m.color; }) }
        ];
        $.each(looks, function (i, v) {
            if (typeof cur[v.p] === "string") {
                es.add({
                    section: "safe", group: "Looks", label: v.label, type: "select", options: v.options,
                    get: function () { return cur[v.p]; },
                    set: function (s, nv) { cur[v.p] = nv; }
                });
            }
        });
    }

    //------------------------------ RISKY ------------------------------
    $.each(levels.st, function (i, v) {
        if ((!v.display || v.n === "cheer") && savedLevels[i] && typeof savedLevels[i].l === "number") {
            es.add({
                section: "risky", group: "Hidden levels", label: v.d, type: "num", min: 0, max: v.cap,
                get: function () { return savedLevels[i].l; },
                set: function (s, nv) { savedLevels[i].l = nv; savedLevels[i].c = 0; }
            });
        }
    });

    $.each(chars, function (i, c) {
        if (!c || typeof c.l !== "number" || ["mainstory", "me", "random", "thinking"].indexOf(c.name) > -1)
            return;
        var charLabel = (c.display || c.name).trim() || c.name;
        es.add({
            section: "risky", group: "Relationship levels", label: charLabel + " level", type: "num", min: 0, max: 999,
            row: c.name, rowLabel: charLabel, columns: ["Level", "Secret"],
            get: function () { return c.l; },
            set: function (s, nv) { c.l = nv; }
        });
        //older saves store secret as null for characters that never had one; treat that as 0
        if (typeof c.secret === "number" || c.secret === null || c.secret === undefined) {
            es.add({
                section: "risky", group: "Relationship levels", label: charLabel + " secret", type: "num", min: 0, max: 100,
                row: c.name, rowLabel: charLabel,
                get: function () { return typeof c.secret === "number" ? c.secret : 0; },
                set: function (s, nv) { c.secret = nv; }
            });
        }
    });

    $.each(es.riskyStats, function (i, n) {
        var entry = es.findBy(gvList, "n", n);
        if (entry !== null)
            es.addAuto("risky", "Counters and flags", n, entry, "t");
    });

    if (cur !== null) {
        $.each(es.riskyBody, function (i, p) {
            if (p in cur) {
                var opts = {};
                if (p === "hairLength") opts = { min: 0, max: 4 };
                if (p === "hairStyle") opts = { options: cl.hairStyle.slice() };
                es.addAuto("risky", "Body", p, cur, p, opts);
            }
        });
        $.each(es.riskyWorn, function (i, p) {
            if (p in cur)
                es.addAuto("risky", "Worn clothes", p, cur, p);
        });
    }

    //owned clothes: the save lists only owned {type, name}; the full catalog comes from cl.list
    if (state.cl && Array.isArray(state.cl.list)) {
        var ownedIndex = function (type, name) {
            for (var k = 0; k < state.cl.list.length; k++) {
                if (state.cl.list[k].type === type && state.cl.list[k].name === name)
                    return k;
            }
            return -1;
        };
        $.each(es.clothesCatalog(), function (i, item) {
            es.add({
                section: "risky", group: "Owned clothes: " + item.type, label: (item.display || item.name) + " [" + item.name + "]", type: "bool",
                get: function () { return ownedIndex(item.type, item.name) > -1; },
                set: function (s, nv) {
                    var at = ownedIndex(item.type, item.name);
                    if (nv && at === -1)
                        state.cl.list.push({ type: item.type, name: item.name });
                    else if (!nv && at > -1)
                        state.cl.list.splice(at, 1);
                }
            });
        });
    }

    var invList = state.inv && state.inv.master ? state.inv.master : [];
    $.each(inv.master, function (i, item) {
        if (item.count === null)
            return;
        var saved = es.findBy(invList, "name", item.name);
        if (saved !== null && typeof saved.count === "number")
            es.add({
                section: "risky", group: "Inventory", label: item.display, type: "num", min: 0, max: 9999,
                get: function () { return saved.count; },
                set: function (s, nv) { saved.count = nv; if (nv > 0) saved.entry = true; }
            });
    });

    if (state.missy && Array.isArray(state.missy.st)) {
        $.each(state.missy.st, function (i, v) {
            if (typeof v === "number" && missy.st[i])
                es.add({
                    section: "risky", group: "Missy", label: missy.st[i].n, type: "num", min: -999999, max: 999999,
                    get: function () { return state.missy.st[i]; },
                    set: function (s, nv) { state.missy.st[i] = nv; }
                });
        });
    }

    if (state.gv && Array.isArray(state.gv.stats)) {
        $.each(state.gv.stats, function (i, v) {
            if (typeof v === "number" && stats.st[i])
                es.add({
                    section: "risky", group: "Activity counters", label: stats.st[i].t + ": " + stats.st[i].n, type: "num", min: 0, max: 999999,
                    get: function () { return state.gv.stats[i]; },
                    set: function (s, nv) { state.gv.stats[i] = nv; }
                });
        });
    }

    //sissy school classes: the save stores one true/false per class, by position in sissy.st
    if (state.gv && Array.isArray(state.gv.sissy)) {
        $.each(sissy.st, function (i, cls) {
            if (typeof state.gv.sissy[i] !== "boolean")
                return;
            es.add({
                section: "risky", group: "Sissy school classes", label: cls.name, type: "bool",
                get: function () { return state.gv.sissy[i]; },
                set: function (s, nv) { state.gv.sissy[i] = nv; }
            });
        });
    }

    //sissy upgrades (qdress): the save stores the ids of unlocked upgrades. Ticking skips the points cost and prerequisite.
    if (state.gv) {
        if (!Array.isArray(state.gv.qdress))
            state.gv.qdress = [];
        $.each(qdress.st, function (i, q) {
            es.add({
                section: "risky", group: "Sissy upgrades", label: q.name, tip: q.desc, type: "bool",
                get: function () { return state.gv.qdress.indexOf(i) > -1; },
                set: function (s, nv) {
                    var at = state.gv.qdress.indexOf(i);
                    if (nv && at === -1)
                        state.gv.qdress.push(i);
                    else if (!nv && at > -1)
                        state.gv.qdress.splice(at, 1);
                }
            });
        });
    }

    //trophies: the save stores the ids of earned trophies. Ticking one here only marks it earned,
    //it doesn't pay out the money/level rewards trophy.add gives in game.
    if (state.gv) {
        if (!Array.isArray(state.gv.trophy))
            state.gv.trophy = [];
        $.each(trophy.st, function (i, t) {
            es.add({
                section: "risky", group: "Trophies", label: sc.replace(t.title), type: "bool",
                get: function () { return state.gv.trophy.indexOf(i) > -1; },
                set: function (s, nv) {
                    var at = state.gv.trophy.indexOf(i);
                    if (nv && at === -1)
                        state.gv.trophy.push(i);
                    else if (!nv && at > -1)
                        state.gv.trophy.splice(at, 1);
                }
            });
        });
    }
};

saves.editSave.inputFor = function (f) {
    var v = f.get();
    var orig, input;
    if (f.type === "bool") {
        orig = v ? "true" : "false";
        input = $('<input type="checkbox" />').prop('checked', !!v);
    }
    else if (f.type === "select") {
        orig = v === null ? "" : String(v);
        input = $('<select></select>');
        var opts = f.options.slice();
        if (orig !== "" && opts.indexOf(orig) === -1)
            opts.unshift(orig);
        if (f.nullable)
            input.append($('<option value=""></option>').text("(none)"));
        $.each(opts, function (i, o) {
            input.append($('<option></option>').attr('value', o).text(o));
        });
        input.val(orig);
    }
    else {
        orig = v === null ? "" : String(v);
        input = $('<input type="text" />').val(orig);
    }
    return input.attr('data-fid', f.id).attr('data-orig', orig);
};

saves.editSave.render = function (key, label, state, data) {
    var es = saves.editSave;
    es.close();
    es.buildFields(state);

    var panel = $('<div class="sv-edit" data-name="phone_save_edit"></div>');
    panel.css('--r', g.ratio);

    var intro = $('<div class="sv-edit-intro"></div>');
    intro.append($('<div class="sv-edit-header"></div>').text("Edit your save"));
    intro.append($('<div class="sv-edit-note"></div>').text("You're probably going to break the game somehow if you edit this, but here it is. " +
        "It may not break when you load, but you can get stuck in a story or a mission if you do. " +
        "I recommend not editing your main save, but here's the power to edit. " +
        "If you edit something and break it, don't go complaining about it. I told you not to."));
    panel.append(intro);

    var top = $('<div class="sv-edit-top"></div>');
    top.append($('<div class="sv-edit-title"></div>').text(label));
    var filter = $('<input type="text" class="sv-edit-filter" placeholder="Search fields..." />');
    top.append(filter);
    panel.append(top);

    var body = $('<div class="sv-edit-body"></div>');
    var sections = {
        safe: $('<div class="sv-edit-section" data-section="safe"></div>'),
        risky: $('<div class="sv-edit-section sv-edit-risky" data-section="risky"></div>')
    };
    var groups = {};
    var rows = {};
    $.each(es.fields, function (i, f) {
        var gKey = f.section + "|" + f.group;
        if (!groups[gKey]) {
            groups[gKey] = $('<div class="sv-edit-group"></div>');
            groups[gKey].append($('<div class="sv-edit-head"></div>').text(f.group));
            var grid = $('<div class="sv-edit-grid"></div>');
            //row fields (one line per item, several inputs) use a single column with column headers
            if (f.row !== undefined) {
                grid.addClass("sv-edit-rows");
                var header = $('<div class="sv-edit-field sv-edit-colhead"><span>Name</span></div>');
                $.each(f.columns || [], function (j, col) {
                    header.append($('<span class="sv-edit-col"></span>').text(col));
                });
                grid.append(header);
            }
            groups[gKey].append(grid);
            sections[f.section].append(groups[gKey]);
        }
        if (f.row !== undefined) {
            var rKey = gKey + "|" + f.row;
            if (!rows[rKey]) {
                rows[rKey] = $('<div class="sv-edit-field"></div>');
                rows[rKey].append($('<span></span>').text(f.rowLabel));
                groups[gKey].find('.sv-edit-grid').append(rows[rKey]);
            }
            rows[rKey].append($('<span class="sv-edit-col"></span>').append(es.inputFor(f)));
            return;
        }
        var row = $('<label class="sv-edit-field"></label>');
        row.append($('<span></span>').text(f.label));
        row.append(es.inputFor(f));
        if (f.tip)
            row.attr('title', f.tip);
        groups[gKey].find('.sv-edit-grid').append(row);
    });

    body.append(sections.safe);
    var riskyToggle = $('<div class="sv-edit-warn"></div>');
    riskyToggle.append($('<div></div>').text("Risky fields: these can skip story content, unlock scenes early or show missing art. Only change them if you know what they do."));
    var showBtn = $('<span class="sv-tab">Show risky fields</span>');
    showBtn.on('click', function () {
        sections.risky.toggle();
        showBtn.text(sections.risky.is(':visible') ? "Hide risky fields" : "Show risky fields");
    });
    riskyToggle.append(showBtn);
    body.append(riskyToggle);
    sections.risky.hide();
    body.append(sections.risky);
    panel.append(body);

    filter.on('input', function () {
        var q = filter.val().trim().toLowerCase();
        panel.find('.sv-edit-field:not(.sv-edit-colhead)').each(function () {
            $(this).toggle(q === "" || $(this).find('span').first().text().toLowerCase().indexOf(q) > -1);
        });
        panel.find('.sv-edit-group').each(function () {
            $(this).toggle($(this).find('.sv-edit-field:not(.sv-edit-colhead)').filter(function () { return this.style.display !== "none"; }).length > 0);
        });
        if (q !== "" && sections.risky.find('.sv-edit-field:not(.sv-edit-colhead)').filter(function () { return this.style.display !== "none"; }).length > 0) {
            sections.risky.show();
            showBtn.text("Hide risky fields");
        }
    });

    var error = $('<div class="sv-edit-error"></div>');
    var buttons = $('<div class="sv-edit-buttons"></div>');
    buttons.append(error);
    buttons.append($('<span class="sv-tab">Cancel</span>').on('click', es.close));
    buttons.append($('<span class="sv-tab sv-tab-current">Save changes</span>').on('click', function () {
        es.apply(key, state, data, panel, error);
    }));
    panel.append(buttons);

    //keep typing out of the game's keyboard shortcuts
    panel.on('keydown keyup keypress', function (e) {
        e.stopPropagation();
        if (e.type === "keydown" && e.key === "Escape")
            es.close();
    });

    $('body').append(panel);
};

//Reads an input back as the value it would save: number, boolean, string or null.
saves.editSave.readInput = function (f, el) {
    if (f.type === "bool")
        return { raw: el.prop('checked') ? "true" : "false", value: el.prop('checked') };
    var raw = String(el.val()).trim();
    if (f.type === "num")
        return { raw: raw, value: /^-?\d+$/.test(raw) ? Number(raw) : NaN };
    return { raw: raw, value: (raw === "" && f.nullable) ? null : raw };
};

saves.editSave.apply = function (key, state, data, panel, error) {
    var es = saves.editSave;
    var errors = [];
    var changes = [];

    panel.find('[data-fid]').each(function () {
        var el = $(this);
        var f = es.fields[Number(el.attr('data-fid'))];
        var r = es.readInput(f, el);
        if (r.raw !== el.attr('data-orig'))
            changes.push({ f: f, raw: r.raw, value: r.value });
    });

    if (changes.length === 0) {
        es.close();
        return;
    }

    //energy is checked against max energy, which may be changing in the same edit
    var newValueOf = function (statName) {
        for (var i = 0; i < changes.length; i++) {
            if (changes[i].f.statName === statName)
                return changes[i].value;
        }
        for (var j = 0; j < es.fields.length; j++) {
            if (es.fields[j].statName === statName)
                return es.fields[j].get();
        }
        return null;
    };

    $.each(changes, function (i, c) {
        var f = c.f;
        if (f.type === "num") {
            if (isNaN(c.value)) {
                errors.push(f.label + ": whole numbers only");
                return;
            }
            var max = f.maxFrom ? newValueOf(f.maxFrom) : f.max;
            if (c.value < f.min || c.value > max)
                errors.push(f.label + ": must be between " + f.min + " and " + max);
        }
        else if (f.type === "text") {
            if (f.name && (c.raw.length < 1 || c.raw.length > 20 || /[<>#"\\]/.test(c.raw)))
                errors.push(f.label + ": 1 to 20 characters, no < > # \" or \\");
            else if (!f.name && (c.raw.length > 60 || /[<>]/.test(c.raw)))
                errors.push(f.label + ": up to 60 characters, no < or >");
            else if (!f.nullable && c.raw === "")
                errors.push(f.label + ": can't be empty");
        }
    });

    if (errors.length > 0) {
        error.html(errors.slice(0, 6).join("<br/>") + (errors.length > 6 ? "<br/>...and " + (errors.length - 6) + " more" : ""));
        return;
    }

    $.each(changes, function (i, c) {
        c.f.set(state, c.value);
    });

    //mark the save as edited; the gv value travels with every later save of this game
    var marker = es.findBy(state.gv.gv, "n", "iFuckedItUp");
    if (marker === null) {
        marker = { n: "iFuckedItUp", t: 0 };
        state.gv.gv.push(marker);
    }
    marker.t = (typeof marker.t === "number" ? marker.t : 0) + 1;

    es.save(key, data, state);
};

//Copies the untouched save into the oldest auto slot (never the slot being edited), then writes the edit.
saves.editSave.save = function (key, originalData, state) {
    saves.getAllMeta().then(function (list) {
        var meta = list[key];
        var backupKey = null;
        var oldest = null;
        for (var i = 1; i <= saves.autoCount; i++) {
            var autoKey = "auto-" + i;
            if (autoKey === key)
                continue;
            if (!list[autoKey]) {
                backupKey = autoKey;
                break;
            }
            var dt = new Date(list[autoKey].saveDt).getTime();
            if (oldest === null || dt < oldest) {
                oldest = dt;
                backupKey = autoKey;
            }
        }
        var backupMeta = $.extend(true, {}, meta);
        backupMeta.room = "Before edit: " + (meta.room || meta.savename);
        backupMeta.saveDt = new Date().toISOString();

        var newMeta = $.extend(true, {}, meta);
        if (typeof state.savename === "string")
            newMeta.savename = state.savename;
        var marker = saves.editSave.findBy(state.gv.gv, "n", "iFuckedItUp");
        newMeta.edited = marker ? marker.t : 1;

        return saves.put(backupKey, backupMeta, originalData).then(function () {
            return saves.put(key, newMeta, JSON.stringify(state));
        }).then(function () {
            saves.editSave.close();
            g.popUpNotice("Save edited. The original was copied to " + saves.slotLabel(backupKey) + ".");
            saves.renderScreen();
        });
    }).catch(function (err) {
        console.error("Save edit failed:", err);
        g.popUpNotice("Unable to save the edit.");
    });
};
