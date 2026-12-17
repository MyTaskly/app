const expoConfig = require('eslint-config-expo/flat');

module.exports = [
  ...expoConfig,
  {
    rules: {
      //'no-console': 'warn',   // solo quando non servono piu` i log

      // Regole pensate per il React Compiler (eslint-plugin-react-hooks 7).
      // L'app non usa il compiler e il pattern `useRef(new Animated.Value(0)).current`
      // e' quello standard di React Native: le teniamo come avvisi da sistemare
      // man mano, non come errori bloccanti.
      'react-hooks/refs': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/purity': 'warn',
      'react-hooks/preserve-manual-memoization': 'warn',
      'react-hooks/static-components': 'warn',
      'react-hooks/error-boundaries': 'warn',

      // TypeScript controlla gia' i membri dei namespace importati; la regola di
      // eslint-plugin-import non riconosce gli enum riesportati da expo-notifications.
      'import/namespace': 'off',
    },
  },
];
