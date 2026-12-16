import "./gesture-handler";
import "@expo/metro-runtime";
import { registerRootComponent } from "expo";
import "fast-text-encoding";
import App from "./src/navigation";

registerRootComponent(App);