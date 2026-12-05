import { useEffect, useRef, useState } from 'react';

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
declare global {
  interface Window {
    BarcodeDetector?: new (opts: { formats: string[] }) => Detector;
  }
}

/**
 * Lee códigos de barras con la cámara (12.4.6): BarcodeDetector donde exista y ZXing como alternativa.
 * El lector USB no necesita esto: escribe el código + Enter en el campo enfocado.
 */
export function CameraScanner({ onCode }: { onCode: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);

  useEffect(() => {
    let stop = () => {};
    const found = (code: string) => {
      if (done.current) return;
      done.current = true;
      navigator.vibrate?.(60);
      onCode(code);
    };
    (async () => {
      try {
        if (window.BarcodeDetector) {
          const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
          const v = video.current!;
          v.srcObject = stream;
          await v.play();
          const detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
          let alive = true;
          stop = () => {
            alive = false;
            stream.getTracks().forEach((t) => t.stop());
          };
          const loop = async () => {
            if (!alive) return;
            const codes = await detector.detect(v).catch(() => []);
            if (codes[0]) found(codes[0].rawValue);
            else setTimeout(() => void loop(), 150);
          };
          void loop();
        } else {
          const { BrowserMultiFormatReader } = await import('@zxing/browser');
          const reader = new BrowserMultiFormatReader();
          const controls = await reader.decodeFromVideoDevice(undefined, video.current!, (result) => {
            if (result) found(result.getText());
          });
          stop = () => controls.stop();
        }
      } catch {
        setError('No se pudo usar la cámara. Revisá el permiso del navegador o escribí el código.');
      }
    })();
    return () => stop();
  }, [onCode]);

  return error ? (
    <div className="banner warn" role="alert">
      {error}
    </div>
  ) : (
    <div className="scanbox">
      <video ref={video} muted playsInline aria-label="Cámara para leer el código de barras" />
    </div>
  );
}
