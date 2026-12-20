import { Buffer } from "buffer";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

// Stellar SDK and the generated contract bindings expect a global Buffer.
if (typeof window !== "undefined") {
  (window as Window & { Buffer?: typeof Buffer }).Buffer =
    (window as Window & { Buffer?: typeof Buffer }).Buffer ?? Buffer;
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Perihelion could not find the #root element.");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
