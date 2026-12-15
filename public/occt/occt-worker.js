// Classic worker: reads STEP / IGES / BREP with occt-import-js (OpenCascade, WASM).
importScripts('occt-import-js.js');
let occtPromise = null;
onmessage = async (ev) => {
  const { id, format, buffer, params } = ev.data;
  try {
    occtPromise ??= occtimportjs({ locateFile: (p) => p });
    const occt = await occtPromise;
    const res = occt.ReadFile(format, new Uint8Array(buffer), params);
    postMessage({ id, result: res });
  } catch (e) {
    postMessage({ id, error: String(e && e.message || e) });
  }
};
