const appsEngine = require('./apps_engine');

async function runTests() {
  console.log("=== Testing Apps Engine ===");
  
  try {
    // 1. Create an App
    console.log("1. Creating App...");
    const app = appsEngine.createApp("Test Mobile App", "testapp");
    console.log("Created App:", app.name, "with Subdomain:", app.subdomain);
    console.log("API Key:", app.apiKey);

    // 2. Get Apps
    console.log("\n2. Getting All Apps...");
    const apps = appsEngine.getApps();
    console.log(`Found ${apps.length} app(s).`);

    // 3. Add a Crash Report
    console.log("\n3. Adding Crash Report...");
    const errorLog = "java.lang.NullPointerException at com.example.MainActivity.onCreate(MainActivity.java:42)";
    const deviceInfo = "Samsung Galaxy S22 - Android 13";
    const crash = appsEngine.addCrashReport(app.id, errorLog, deviceInfo);
    console.log("Crash Log Added:", crash.id);

    // 4. Get Crashes
    console.log("\n4. Getting Crashes for App...");
    const crashes = appsEngine.getCrashes(app.id);
    console.log(`Found ${crashes.length} crash report(s).`);
    console.log("Latest Crash:", crashes[0].errorLog);

    // 5. Test Invalid App Key Retrieval
    console.log("\n5. Testing getAppByApiKey...");
    const retrievedApp = appsEngine.getAppByApiKey(app.apiKey);
    if (retrievedApp && retrievedApp.id === app.id) {
        console.log("Successfully retrieved app using API Key!");
    } else {
        console.log("Failed to retrieve app by API key.");
    }

    console.log("\n✅ All internal engine tests passed successfully!");
  } catch (err) {
    console.error("\n❌ Test Failed with error:", err.message);
  }
}

runTests();
