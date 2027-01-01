import { createRoot } from "react-dom/client";
import { DesktopWidget } from "./DesktopWidget.js";
import "./widget.css";

createRoot(document.getElementById("root")!).render(<DesktopWidget bridge={window.sedesWidget} />);
