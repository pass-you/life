# 人生日历 release 混淆规则
# WebView JS 桥：方法名由 assets/*.js 按名字调用，必须保留。
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
# 桥宿主内部类整体保留（Bridge 持有外部 MainActivity 引用，R8 对内部类裁剪偶有误伤）。
-keep class com.xiexiangyan.lifecalendar.MainActivity$Bridge { *; }

# 投屏/无障碍服务经 AndroidManifest 与系统 Settings 字符串引用，AGP 默认规则已保留组件，
# 这里兜底保留 cast 全家，防止 Intent action 字符串关联的类被合并改名。
-keep class com.xiexiangyan.lifecalendar.Cast* { *; }

# Kotlin 协程/stdlib 常见警告静音
-dontwarn kotlin.**
-dontwarn org.jetbrains.annotations.**