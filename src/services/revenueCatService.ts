import Purchases, { type CustomerInfo, type PurchasesOfferings as Offerings, type PurchasesPackage } from 'react-native-purchases';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS } from '../constants/authConstants';
import { getValidToken } from './authService';
import axios from './axiosInstance';

class RevenueCatService {
  private static instance: RevenueCatService | null = null;
  private initialized: boolean = false;

  private constructor() {}

  static getInstance(): RevenueCatService {
    if (!RevenueCatService.instance) {
      RevenueCatService.instance = new RevenueCatService();
      RevenueCatService.instance.init();
    }
    return RevenueCatService.instance;
  }

  private init(): void {
    if (this.initialized) return;
    if (Platform.OS !== 'android') return;

    const apiKey = Constants.expoConfig?.extra?.revenueCatAndroidPublicKey
      ?? process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_PUBLIC_KEY;

    if (!apiKey) {
      console.warn('RevenueCat: missing API key. Set EXPO_PUBLIC_REVENUECAT_ANDROID_PUBLIC_KEY in .env');
      return;
    }

    Purchases.configure({ apiKey });
    this.initialized = true;
  }

  async getOfferings(): Promise<Offerings | null> {
    if (!this.initialized) return null;
    try {
      const offerings = await Purchases.getOfferings();
      if (offerings.current) {
        console.log('[RevenueCat] Current offering:', offerings.current.identifier);
        offerings.current.availablePackages.forEach((pkg) => {
          console.log(`[RevenueCat] Package "${pkg.identifier}" — ${pkg.product.priceString} (${pkg.product.identifier})`);
        });
      } else {
        console.log('[RevenueCat] No current offering available');
      }
      return offerings;
    } catch (error) {
      // SDK already logs the full error; keep our log at debug level
      console.debug('RevenueCat offerings unavailable:', error.code);
      return null;
    }
  }

  private async identifyCustomer(): Promise<void> {
    if (!this.initialized) throw new Error('Purchases unavailable');
    const token = await getValidToken();
    if (!token) throw new Error('Sign in before making a purchase');
    // The server is the authoritative identity. A cached ID may be missing
    // on older installs or belong to a previously signed-in account.
    const authorization = `Bearer ${token.replace(/^Bearer\s+/i, '')}`;
    const { data } = await axios.get('/auth/me', { headers: { Authorization: authorization } });
    const userId = String(data?.id ?? '');
    const currentToken = await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN);
    if (!/^[1-9]\d*$/.test(userId) || currentToken?.replace(/^Bearer\s+/i, '') !== token.replace(/^Bearer\s+/i, '')) {
      throw new Error('Sign in again before making a purchase');
    }
    if (await Purchases.getAppUserID() !== userId) await Purchases.logIn(userId);
  }

  async purchasePlan(pkg: PurchasesPackage): Promise<CustomerInfo> {
    await this.identifyCustomer();
    const { customerInfo } = await Purchases.purchasePackage(pkg);
    return customerInfo;
  }

  async restorePurchases(): Promise<CustomerInfo> {
    await this.identifyCustomer();
    return Purchases.restorePurchases();
  }
}

export default RevenueCatService;
export type { Offerings, PurchasesPackage, CustomerInfo };
