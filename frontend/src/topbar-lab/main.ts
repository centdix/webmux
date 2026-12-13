import "../app.css";
import { mount } from "svelte";
import TopbarLab from "./TopbarLab.svelte";

mount(TopbarLab, { target: document.getElementById("app")! });
