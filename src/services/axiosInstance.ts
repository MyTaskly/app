import axios from 'axios';
import { API_BASE_URL } from '../constants/authConstants';

// Crea un'istanza axios separata per evitare cicli di dipendenze
const axiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15_000,
  allowAbsoluteUrls: false,
  headers: {
    'Content-Type': 'application/json',
    ...(process.env.EXPO_PUBLIC_API_SECRET_KEY && {
      'X-API-Key': process.env.EXPO_PUBLIC_API_SECRET_KEY,
    }),
  },
});

export default axiosInstance;
