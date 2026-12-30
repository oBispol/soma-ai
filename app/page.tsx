"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Webcam from "react-webcam";
import { createWorker, PSM } from "tesseract.js";

const formatBRL = (value: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value);

export default function Home() {
  const webcamRef = useRef<Webcam>(null);
  const workerRef = useRef<Awaited<ReturnType<typeof createWorker>> | null>(null);
  const [history, setHistory] = useState<Array<{ price: number; quantity: number; subtotal: number }>>([]);
  const total = Math.round(history.reduce((sum, item) => sum + item.subtotal, 0) * 100) / 100;
  const lastItem = history[history.length - 1] ?? null;
  const [isProcessing, setIsProcessing] = useState(false);
  const [status, setStatus] = useState("Iniciando OCR...");
  const [quantity, setQuantity] = useState<number | null>(null);
  const [lastCrop, setLastCrop] = useState<string | null>(null); // Diagnóstico temporário

  const pressRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    timer: ReturnType<typeof setTimeout> | null;
    activated: boolean;
    quantity: number;
  } | null>(null);
  const handledClickRef = useRef(false);

  useEffect(() => {
    (async () => {
      try {
        const worker = await createWorker("eng");
        await worker.setParameters({
          tessedit_char_whitelist: "0123456789,.",
          tessedit_pageseg_mode: PSM.SPARSE_TEXT, // Mantemos 11 para evitar juntar R$ com o preço
        });
        workerRef.current = worker;
        setStatus("Alinhe a etiqueta na mira");
      } catch {
        setStatus("Erro ao iniciar OCR");
      }
    })();
    return () => {
      workerRef.current?.terminate();
      if (pressRef.current?.timer) clearTimeout(pressRef.current.timer);
    };
  }, []);

  const parsePrice = (text: string): number | null => {
    const commaMatches = text.match(/(\d{1,3}(?:\.\d{3})+|\d+)\s*,\s*(\d{1,2})\b/g);
    if (commaMatches) {
      for (const m of commaMatches) {
        const cleanStr = m.replace(/\s+/g, "").replace(/\./g, "").replace(",", ".");
        const value = parseFloat(cleanStr);
        if (value > 0 && value < 10000) return Math.round(value * 100) / 100;
      }
    }

    const dotMatches = text.match(/(\d+)\s*\.\s*(\d{1,2})\b/g);
    if (dotMatches) {
      for (const m of dotMatches) {
        const cleanStr = m.replace(/\s+/g, "");
        const value = parseFloat(cleanStr);
        if (value > 0 && value < 10000) return Math.round(value * 100) / 100;
      }
    }

    return null;
  };

  const captureAndCalculate = useCallback(async (quantityToAdd = 1) => {
    if (isProcessing || !workerRef.current) return;
    setIsProcessing(true);
    setStatus("Processando...");

    try {
      const video = webcamRef.current?.video;
      if (!video) {
        setStatus("Erro ao acessar câmera");
        setIsProcessing(false);
        return;
      }

      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const rect = video.getBoundingClientRect();
      const rw = rect.width;
      const rh = rect.height;

      const coverScale = Math.max(rw / vw, rh / vh);
      const displayedW = vw * coverScale;
      const displayedH = vh * coverScale;
      const offsetX = (rw - displayedW) / 2;
      const offsetY = (rh - displayedH) / 2;

      // Mira exibida (320x240) encolhida 4px para cada lado, para capturar
      // exatamente o conteúdo de dentro da moldura.
      const crossW = 320 - 8;
      const crossH = 240 - 8;
      const cx = rw / 2;
      const cy = rh / 2;

      const cropX = Math.max(0, Math.round((cx - crossW / 2 - offsetX) / coverScale));
      const cropY = Math.max(0, Math.round((cy - crossH / 2 - offsetY) / coverScale));
      const cropW = Math.min(vw - cropX, Math.round(crossW / coverScale));
      const cropH = Math.min(vh - cropY, Math.round(crossH / coverScale));

      const SCALE_FACTOR = 2;
      const canvas = document.createElement("canvas");
      canvas.width = cropW * SCALE_FACTOR;
      canvas.height = cropH * SCALE_FACTOR;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;

      ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, canvas.width, canvas.height);

      // Preparação única da imagem: cinza, inversão se o fundo for escuro
      // (etiqueta preta) e estiramento de contraste.
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const pixels = imageData.data;
      const gray = new Float32Array(canvas.width * canvas.height);
      let sum = 0;
      for (let i = 0, p = 0; i < pixels.length; i += 4, p++) {
        const luminance = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
        gray[p] = luminance;
        sum += luminance;
      }
      const invert = sum / gray.length < 128;
      let min = Infinity;
      let max = -Infinity;
      for (let p = 0; p < gray.length; p++) {
        if (invert) gray[p] = 255 - gray[p];
        if (gray[p] < min) min = gray[p];
        if (gray[p] > max) max = gray[p];
      }
      const range = max - min;
      for (let i = 0, p = 0; i < pixels.length; i += 4, p++) {
        const mapped = range > 20 ? ((gray[p] - min) / range) * 255 : gray[p];
        pixels[i] = mapped;
        pixels[i + 1] = mapped;
        pixels[i + 2] = mapped;
        pixels[i + 3] = 255;
      }
      ctx.putImageData(imageData, 0, 0);

      // Margem branca ao redor do texto para o OCR.
      const padded = document.createElement("canvas");
      padded.width = canvas.width + 40;
      padded.height = canvas.height + 40;
      const paddedCtx = padded.getContext("2d")!;
      paddedCtx.fillStyle = "#ffffff";
      paddedCtx.fillRect(0, 0, padded.width, padded.height);
      paddedCtx.drawImage(canvas, 20, 20);
      const processedImage = padded.toDataURL("image/png");
      setLastCrop(processedImage);

      const { data } = await workerRef.current.recognize(processedImage, undefined, {
        blocks: true,
      });

      const allWords = data.blocks?.flatMap(b =>
        b.paragraphs?.flatMap(p =>
          p.lines?.flatMap(l => l.words ?? [])
        ) ?? []
      ) ?? [];

      const highConfWords = allWords.filter(w => w.confidence >= 50);
      const price = highConfWords.length > 0
        ? parsePrice(highConfWords.map(w => w.text).join(" "))
        : null;

      if (price !== null) {
        const added = Math.round(price * quantityToAdd * 100) / 100;
        setHistory(prev => [...prev, { price, quantity: quantityToAdd, subtotal: added }]);
        setStatus(
          quantityToAdd > 1
            ? `Adicionado: ${quantityToAdd}× ${formatBRL(price)} = ${formatBRL(added)}`
            : `Adicionado: ${formatBRL(price)}`
        );
      } else {
        setStatus("Preço não encontrado. Tente novamente.");
      }
    } catch {
      setStatus("Erro ao processar imagem");
    } finally {
      setIsProcessing(false);
    }
  }, [isProcessing]);

  const removeLastItem = () => {
    if (history.length === 0) return;
    setHistory(prev => prev.slice(0, -1));
    setStatus("Último item removido");
  };

  const clearPressTimer = () => {
    if (pressRef.current?.timer) {
      clearTimeout(pressRef.current.timer);
      pressRef.current.timer = null;
    }
  };

  const handleSomarPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (isProcessing || pressRef.current) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Sem captura de ponteiro, o gesto continua com os eventos do botão.
    }
    pressRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      timer: setTimeout(() => {
        if (pressRef.current) {
          pressRef.current.activated = true;
          pressRef.current.quantity = 1;
          setQuantity(1);
        }
      }, 300),
      activated: false,
      quantity: 1,
    };
  };

  const handleSomarPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== e.pointerId || !press.activated) return;
    const distance = Math.max(e.clientX - press.startX, press.startY - e.clientY, 0);
    const nextQuantity = Math.min(10, Math.max(1, 1 + Math.floor(distance / 30)));
    if (nextQuantity !== press.quantity) {
      press.quantity = nextQuantity;
      setQuantity(nextQuantity);
    }
  };

  const endSomarPress = (e: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== e.pointerId) return;
    clearPressTimer();
    const quantityToAdd = press.activated ? press.quantity : 1;
    pressRef.current = null;
    setQuantity(null);
    if (cancelled) return;
    handledClickRef.current = true;
    void captureAndCalculate(quantityToAdd);
  };

  const handleSomarClick = () => {
    if (handledClickRef.current) {
      handledClickRef.current = false;
      return;
    }
    void captureAndCalculate(1);
  };

  return (
    <div className="relative h-full w-full bg-black">
      <Webcam
        ref={webcamRef}
        audio={false}
        screenshotFormat="image/jpeg"
        screenshotQuality={0.8}
        videoConstraints={{
          facingMode: "environment",
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        }}
        className="absolute inset-0 h-full w-full object-cover"
      />

      {/* Overlay escuro com mira */}
      <div className="pointer-events-none absolute inset-0">
        {/* Bordas escuras */}
        <div className="absolute inset-0 bg-black/40" />

        {/* Mira central transparente */}
        <div className="absolute left-1/2 top-1/2 h-60 w-80 -translate-x-1/2 -translate-y-1/2 rounded-lg border-2 border-white/80 bg-transparent shadow-[0_0_0_9999px_rgba(0,0,0,0.4)]" />

        {/* Texto de orientação */}
        <div className="absolute left-1/2 top-[calc(50%+120px)] -translate-x-1/2 text-center">
          <p className="text-sm text-white/70">{status}</p>
        </div>
      </div>

      {/* Header */}
      <div className="absolute left-0 right-0 top-0 z-10 bg-gradient-to-b from-black/80 to-transparent p-4">
        <h1 className="text-center text-xl font-bold text-green-400">
          SomaAI
        </h1>
      </div>

      {/* Diagnóstico temporário: recorte exato enviado ao OCR */}
      {lastCrop && (
        <div className="pointer-events-none absolute left-2 top-16 z-10 w-40">
          <p className="mb-1 text-[10px] text-white/70">Recorte enviado ao OCR</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lastCrop} alt="Recorte enviado ao OCR" className="w-full rounded border-2 border-green-500 bg-white" />
        </div>
      )}

      {/* Painel inferior */}
      <div className="absolute bottom-0 left-0 right-0 z-10 bg-gradient-to-t from-black/90 to-transparent p-6 pt-12">
        {/* Total */}
        <div className="mb-4 text-center">
          <p className="text-sm text-white/60">Total Estimado</p>
          <p className="text-4xl font-bold text-green-400">
            {formatBRL(total)}
          </p>
          {lastItem !== null && (
            <p className="mt-1 text-xs text-white/40">
              {lastItem.quantity > 1
                ? `Último item: ${lastItem.quantity}× ${formatBRL(lastItem.price)}`
                : `Último item: ${formatBRL(lastItem.price)}`}
            </p>
          )}
        </div>

        {/* Barra de quantidade (segurar e arrastar) */}
        {quantity !== null && (
          <div className="mx-auto mb-4 w-full max-w-sm">
            <div className="mb-1 flex justify-between text-xs text-white/60">
              <span>1</span>
              <span>10</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/20">
              <div
                className="h-full rounded-full bg-green-500 transition-[width] duration-75"
                style={{ width: `${((quantity - 1) / 9) * 100}%` }}
              />
            </div>
          </div>
        )}

        {/* Botões */}
        <div className="flex gap-4">
          <button
            onClick={removeLastItem}
            className="flex-1 rounded-full bg-white/10 py-4 text-lg font-semibold text-white transition-colors hover:bg-white/20 active:scale-95"
          >
            Zerar
          </button>
          <button
            onPointerDown={handleSomarPointerDown}
            onPointerMove={handleSomarPointerMove}
            onPointerUp={e => endSomarPress(e, false)}
            onPointerCancel={e => endSomarPress(e, true)}
            onContextMenu={e => e.preventDefault()}
            onClick={handleSomarClick}
            disabled={isProcessing}
            className="flex-1 touch-none rounded-full bg-green-500 py-4 text-lg font-semibold text-white transition-colors hover:bg-green-600 active:scale-95 disabled:opacity-50 disabled:active:scale-100"
          >
            {isProcessing
              ? "Lendo..."
              : quantity !== null
                ? `Somar ${quantity} ${quantity === 1 ? "item" : "itens"}`
                : "Somar Item"}
          </button>
        </div>
      </div>
    </div>
  );
}
