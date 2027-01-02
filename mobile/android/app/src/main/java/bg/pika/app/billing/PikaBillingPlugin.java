package bg.pika.app.billing;

import android.app.Activity;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import com.android.billingclient.api.BillingClient;
import com.android.billingclient.api.BillingClientStateListener;
import com.android.billingclient.api.BillingFlowParams;
import com.android.billingclient.api.BillingResult;
import com.android.billingclient.api.PendingPurchasesParams;
import com.android.billingclient.api.ProductDetails;
import com.android.billingclient.api.Purchase;
import com.android.billingclient.api.PurchasesUpdatedListener;
import com.android.billingclient.api.QueryProductDetailsParams;
import com.android.billingclient.api.QueryPurchasesParams;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONException;

/**
 * Тънък Capacitor мост към Google Play Billing Library (само еднократни продукти, INAPP).
 *
 * Принципи:
 *  - Мостът НЕ е авторитетен: никога не прави acknowledge/consume и не решава дали покупката е валидна. Всичко това е
 *    на сървъра (Google Play Developer API). Клиентът само стартира потока и връща purchaseToken.
 *  - Четири метода: isReady, queryProductDetails, launchPurchase, queryUnconsumed.
 *  - Няма бизнес логика, цени или секрети. obfuscatedAccountId/obfuscatedProfileId идват от сървъра (prepare).
 *  - Един активен платежен поток наведнъж.
 */
@CapacitorPlugin(name = "PikaBilling")
public class PikaBillingPlugin extends Plugin implements PurchasesUpdatedListener {

    private static final int MAX_PRODUCT_IDS = 50;

    private BillingClient billingClient;
    private final Map<String, ProductDetails> detailsCache = new HashMap<>();
    private final Object flowLock = new Object();
    @Nullable
    private PluginCall purchaseCall;
    @Nullable
    private String purchaseProductId;

    @Override
    public void load() {
        billingClient = BillingClient.newBuilder(getContext())
            .setListener(this)
            .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
            .enableAutoServiceReconnection()
            .build();
    }

    // ───────────────────────────── методи ─────────────────────────────

    @PluginMethod
    public void isReady(final PluginCall call) {
        ensureConnected(
            new Connected() {
                @Override
                public void onConnected() {
                    JSObject result = new JSObject();
                    result.put("ready", true);
                    call.resolve(result);
                }

                @Override
                public void onFailed(@NonNull BillingResult result) {
                    JSObject response = new JSObject();
                    response.put("ready", false);
                    response.put("code", codeName(result.getResponseCode()));
                    call.resolve(response);
                }
            }
        );
    }

    @PluginMethod
    public void queryProductDetails(final PluginCall call) {
        final List<String> ids = readStringArray(call, "productIds");
        if (ids == null || ids.isEmpty() || ids.size() > MAX_PRODUCT_IDS) {
            call.reject("productIds трябва да е списък от 1 до " + MAX_PRODUCT_IDS + " продукта.", "invalid_request");
            return;
        }
        ensureConnected(
            new Connected() {
                @Override
                public void onConnected() {
                    queryDetails(ids, call);
                }

                @Override
                public void onFailed(@NonNull BillingResult result) {
                    call.reject("Google Play Billing не е наличен.", codeName(result.getResponseCode()));
                }
            }
        );
    }

    @PluginMethod
    public void launchPurchase(final PluginCall call) {
        final String productId = call.getString("productId");
        final String obfuscatedAccountId = call.getString("obfuscatedAccountId");
        final String obfuscatedProfileId = call.getString("obfuscatedProfileId");
        if (isBlank(productId) || isBlank(obfuscatedAccountId) || isBlank(obfuscatedProfileId)) {
            call.reject("productId, obfuscatedAccountId и obfuscatedProfileId са задължителни.", "invalid_request");
            return;
        }
        synchronized (flowLock) {
            if (purchaseCall != null) {
                call.reject("Друга покупка е в ход.", "purchase_in_progress");
                return;
            }
            purchaseCall = call;
            purchaseProductId = productId;
        }
        ensureConnected(
            new Connected() {
                @Override
                public void onConnected() {
                    startFlow(productId, obfuscatedAccountId, obfuscatedProfileId);
                }

                @Override
                public void onFailed(@NonNull BillingResult result) {
                    finishPurchase(rejectPayload("Google Play Billing не е наличен.", codeName(result.getResponseCode())), true);
                }
            }
        );
    }

    @PluginMethod
    public void queryUnconsumed(final PluginCall call) {
        ensureConnected(
            new Connected() {
                @Override
                public void onConnected() {
                    billingClient.queryPurchasesAsync(
                        QueryPurchasesParams.newBuilder().setProductType(BillingClient.ProductType.INAPP).build(),
                        (billingResult, purchases) -> {
                            if (billingResult.getResponseCode() != BillingClient.BillingResponseCode.OK) {
                                call.reject("Покупките не могат да бъдат прочетени.", codeName(billingResult.getResponseCode()));
                                return;
                            }
                            JSArray list = new JSArray();
                            for (Purchase purchase : purchases) {
                                // Само PURCHASED и PENDING; сървърът решава какво да прави с тях.
                                if (purchase.getPurchaseState() != Purchase.PurchaseState.UNSPECIFIED_STATE) {
                                    list.put(purchaseToJson(purchase));
                                }
                            }
                            JSObject result = new JSObject();
                            result.put("purchases", list);
                            call.resolve(result);
                        }
                    );
                }

                @Override
                public void onFailed(@NonNull BillingResult result) {
                    call.reject("Google Play Billing не е наличен.", codeName(result.getResponseCode()));
                }
            }
        );
    }

    // ───────────────────────────── вътрешни ─────────────────────────────

    private interface Connected {
        void onConnected();

        void onFailed(@NonNull BillingResult result);
    }

    private void ensureConnected(final Connected callback) {
        if (billingClient.isReady()) {
            callback.onConnected();
            return;
        }
        billingClient.startConnection(
            new BillingClientStateListener() {
                @Override
                public void onBillingSetupFinished(@NonNull BillingResult result) {
                    if (result.getResponseCode() == BillingClient.BillingResponseCode.OK) {
                        callback.onConnected();
                    } else {
                        callback.onFailed(result);
                    }
                }

                @Override
                public void onBillingServiceDisconnected() {
                    // Повторното свързване става при следващото извикване (и автоматично чрез enableAutoServiceReconnection).
                }
            }
        );
    }

    private void queryDetails(final List<String> ids, final PluginCall call) {
        List<QueryProductDetailsParams.Product> products = new ArrayList<>();
        for (String id : ids) {
            products.add(QueryProductDetailsParams.Product.newBuilder().setProductId(id).setProductType(BillingClient.ProductType.INAPP).build());
        }
        billingClient.queryProductDetailsAsync(
            QueryProductDetailsParams.newBuilder().setProductList(products).build(),
            (billingResult, queryResult) -> {
                if (billingResult.getResponseCode() != BillingClient.BillingResponseCode.OK) {
                    call.reject("Продуктите не могат да бъдат прочетени.", codeName(billingResult.getResponseCode()));
                    return;
                }
                JSArray found = new JSArray();
                for (ProductDetails details : queryResult.getProductDetailsList()) {
                    synchronized (detailsCache) {
                        detailsCache.put(details.getProductId(), details);
                    }
                    found.put(detailsToJson(details));
                }
                JSArray unfetched = new JSArray();
                for (com.android.billingclient.api.UnfetchedProduct missing : queryResult.getUnfetchedProductList()) {
                    unfetched.put(missing.getProductId());
                }
                JSObject result = new JSObject();
                result.put("products", found);
                result.put("unfetched", unfetched);
                call.resolve(result);
            }
        );
    }

    private void startFlow(final String productId, final String obfuscatedAccountId, final String obfuscatedProfileId) {
        ProductDetails cached;
        synchronized (detailsCache) {
            cached = detailsCache.get(productId);
        }
        if (cached != null) {
            launchWithDetails(cached, obfuscatedAccountId, obfuscatedProfileId);
            return;
        }
        List<QueryProductDetailsParams.Product> products = new ArrayList<>();
        products.add(QueryProductDetailsParams.Product.newBuilder().setProductId(productId).setProductType(BillingClient.ProductType.INAPP).build());
        billingClient.queryProductDetailsAsync(
            QueryProductDetailsParams.newBuilder().setProductList(products).build(),
            (billingResult, queryResult) -> {
                if (billingResult.getResponseCode() != BillingClient.BillingResponseCode.OK || queryResult.getProductDetailsList().isEmpty()) {
                    finishPurchase(rejectPayload("Продуктът не е наличен в Google Play.", "item_unavailable"), true);
                    return;
                }
                ProductDetails details = queryResult.getProductDetailsList().get(0);
                synchronized (detailsCache) {
                    detailsCache.put(details.getProductId(), details);
                }
                launchWithDetails(details, obfuscatedAccountId, obfuscatedProfileId);
            }
        );
    }

    private void launchWithDetails(ProductDetails details, String obfuscatedAccountId, String obfuscatedProfileId) {
        final Activity activity = getActivity();
        if (activity == null) {
            finishPurchase(rejectPayload("Няма активен екран за плащане.", "no_activity"), true);
            return;
        }
        BillingFlowParams.ProductDetailsParams.Builder productParams = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(details);
        List<ProductDetails.OneTimePurchaseOfferDetails> offers = details.getOneTimePurchaseOfferDetailsList();
        if (offers != null && !offers.isEmpty() && offers.get(0).getOfferToken() != null) {
            productParams.setOfferToken(offers.get(0).getOfferToken());
        }
        List<BillingFlowParams.ProductDetailsParams> list = new ArrayList<>();
        list.add(productParams.build());
        BillingFlowParams flowParams = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(list)
            .setObfuscatedAccountId(obfuscatedAccountId)
            .setObfuscatedProfileId(obfuscatedProfileId)
            .build();
        // launchBillingFlow трябва да се вика от главната нишка.
        activity.runOnUiThread(() -> {
            BillingResult result = billingClient.launchBillingFlow(activity, flowParams);
            if (result.getResponseCode() != BillingClient.BillingResponseCode.OK) {
                finishPurchase(statusPayload(result.getResponseCode(), null), false);
            }
        });
    }

    @Override
    public void onPurchasesUpdated(@NonNull BillingResult result, @Nullable List<Purchase> purchases) {
        if (result.getResponseCode() == BillingClient.BillingResponseCode.OK && purchases != null && !purchases.isEmpty()) {
            String expected;
            synchronized (flowLock) {
                expected = purchaseProductId;
            }
            Purchase match = null;
            for (Purchase purchase : purchases) {
                if (expected != null && purchase.getProducts().contains(expected)) {
                    match = purchase;
                    break;
                }
            }
            if (match == null) {
                match = purchases.get(0);
            }
            finishPurchase(statusPayload(result.getResponseCode(), match), false);
            return;
        }
        finishPurchase(statusPayload(result.getResponseCode(), null), false);
    }

    /** Завършва активния платежен поток точно веднъж. */
    private void finishPurchase(JSObject payload, boolean asRejection) {
        PluginCall call;
        synchronized (flowLock) {
            call = purchaseCall;
            purchaseCall = null;
            purchaseProductId = null;
        }
        if (call == null) {
            return;
        }
        if (asRejection) {
            call.reject(payload.getString("message", "Покупката не може да бъде стартирана."), payload.getString("code", "error"));
        } else {
            call.resolve(payload);
        }
    }

    private static JSObject rejectPayload(String message, String code) {
        JSObject payload = new JSObject();
        payload.put("message", message);
        payload.put("code", code);
        return payload;
    }

    /** status: purchased | pending | canceled | already_owned | error */
    private static JSObject statusPayload(int responseCode, @Nullable Purchase purchase) {
        JSObject payload = new JSObject();
        String status;
        if (responseCode == BillingClient.BillingResponseCode.OK && purchase != null) {
            status = purchase.getPurchaseState() == Purchase.PurchaseState.PENDING ? "pending" : "purchased";
            payload.put("purchase", purchaseToJson(purchase));
        } else if (responseCode == BillingClient.BillingResponseCode.USER_CANCELED) {
            status = "canceled";
        } else if (responseCode == BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED) {
            status = "already_owned";
        } else {
            status = "error";
        }
        payload.put("status", status);
        payload.put("code", codeName(responseCode));
        return payload;
    }

    private static JSObject purchaseToJson(Purchase purchase) {
        JSObject json = new JSObject();
        JSArray products = new JSArray();
        for (String id : purchase.getProducts()) {
            products.put(id);
        }
        json.put("productIds", products);
        json.put("purchaseToken", purchase.getPurchaseToken());
        json.put("orderId", purchase.getOrderId());
        json.put("purchaseState", purchase.getPurchaseState() == Purchase.PurchaseState.PENDING ? "pending" : "purchased");
        json.put("quantity", purchase.getQuantity());
        json.put("acknowledged", purchase.isAcknowledged());
        return json;
    }

    private static JSObject detailsToJson(ProductDetails details) {
        JSObject json = new JSObject();
        json.put("productId", details.getProductId());
        json.put("title", details.getTitle());
        json.put("description", details.getDescription());
        ProductDetails.OneTimePurchaseOfferDetails offer = null;
        List<ProductDetails.OneTimePurchaseOfferDetails> offers = details.getOneTimePurchaseOfferDetailsList();
        if (offers != null && !offers.isEmpty()) {
            offer = offers.get(0);
        }
        if (offer != null) {
            json.put("formattedPrice", offer.getFormattedPrice());
            json.put("priceAmountMicros", offer.getPriceAmountMicros());
            json.put("priceCurrencyCode", offer.getPriceCurrencyCode());
        }
        return json;
    }

    @Nullable
    private static List<String> readStringArray(PluginCall call, String name) {
        JSArray array = call.getArray(name);
        if (array == null) {
            return null;
        }
        List<String> out = new ArrayList<>();
        try {
            for (int i = 0; i < array.length(); i++) {
                String value = array.getString(i);
                if (value == null || value.trim().isEmpty()) {
                    return null;
                }
                out.add(value.trim());
            }
        } catch (JSONException e) {
            return null;
        }
        return out;
    }

    private static boolean isBlank(@Nullable String value) {
        return value == null || value.trim().isEmpty();
    }

    private static String codeName(int responseCode) {
        switch (responseCode) {
            case BillingClient.BillingResponseCode.OK:
                return "ok";
            case BillingClient.BillingResponseCode.USER_CANCELED:
                return "user_canceled";
            case BillingClient.BillingResponseCode.SERVICE_UNAVAILABLE:
                return "service_unavailable";
            case BillingClient.BillingResponseCode.BILLING_UNAVAILABLE:
                return "billing_unavailable";
            case BillingClient.BillingResponseCode.ITEM_UNAVAILABLE:
                return "item_unavailable";
            case BillingClient.BillingResponseCode.DEVELOPER_ERROR:
                return "developer_error";
            case BillingClient.BillingResponseCode.ERROR:
                return "error";
            case BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED:
                return "already_owned";
            case BillingClient.BillingResponseCode.ITEM_NOT_OWNED:
                return "item_not_owned";
            case BillingClient.BillingResponseCode.NETWORK_ERROR:
                return "network_error";
            case BillingClient.BillingResponseCode.FEATURE_NOT_SUPPORTED:
                return "feature_not_supported";
            case BillingClient.BillingResponseCode.SERVICE_DISCONNECTED:
                return "service_disconnected";
            default:
                return "code_" + responseCode;
        }
    }
}
