plugins {
    id("com.gtnewhorizons.gtnhconvention")
}

// No test framework is available offline here, so the checks under src/test are plain programs.
val runChecks by tasks.registering(JavaExec::class) {
    classpath = sourceSets["test"].runtimeClasspath
    mainClass.set("alu.aiplayer.task.StatusLabelCheck")
}

tasks.named<Test>("test") {
    failOnNoDiscoveredTests = false
    dependsOn(runChecks)
}
