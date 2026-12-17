import Stripe from 'stripe'

// Единствено място, където сървърът създава Stripe клиент.
//
// Само за тестове: когато ключът е ТЕСТОВ (sk_test_…) и е зададена
// STRIPE_TEST_API_BASE_URL (напр. http://127.0.0.1:12111), SDK-то говори с
// локален mock вместо с api.stripe.com — така checkout/webhook потоците се
// проверяват от край до край без мрежа и без реални плащания. С жив ключ
// (sk_live_…) или без тази променлива поведението е непроменено: стандартният
// Stripe клиент. Тестов ключ не може да извърши реално плащане.
export function createStripeClient(secretKey: string, env: Record<string, string | undefined> = process.env): Stripe {
  const baseUrl = env.STRIPE_TEST_API_BASE_URL?.trim()

  if (baseUrl && secretKey.startsWith('sk_test_')) {
    try {
      const url = new URL(baseUrl)
      const protocol = url.protocol === 'https:' ? 'https' : 'http'
      return new Stripe(secretKey, {
        host: url.hostname,
        port: url.port === '' ? (protocol === 'https' ? 443 : 80) : Number(url.port),
        protocol,
      })
    } catch {
      // Невалиден тестов адрес → стандартният клиент (никога не „отваря“ нещо ново).
    }
  }

  return new Stripe(secretKey)
}
