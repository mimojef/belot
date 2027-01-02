package bg.pika.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import bg.pika.app.billing.PikaBillingPlugin;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Локални (не npm) плъгини се регистрират ПРЕДИ super.onCreate.
        registerPlugin(PikaBillingPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
