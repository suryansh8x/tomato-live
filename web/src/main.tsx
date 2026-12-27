import { render } from "preact";
import { App } from "./app";
import { initApp } from "./store";
import "./styles.css";

initApp();
const root = document.getElementById("app");
if (root) render(<App />, root);
