import "./gesture-handler";
import "@expo/metro-runtime";
import { registerRootComponent } from "expo";
import "fast-text-encoding";

// Importa Insights
import 'expo-insights';

// Importa il tuo App component
import App from "./src/navigation";

registerRootComponent(App);
