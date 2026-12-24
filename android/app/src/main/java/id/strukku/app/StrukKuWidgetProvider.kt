package id.strukku.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

class StrukKuWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        for (appWidgetId in appWidgetIds) {
            updateWidget(context, appWidgetManager, appWidgetId)
        }
    }

    companion object {
        const val PREFS_NAME = "strukku_widget_prefs"
        const val KEY_BALANCE = "balance_text"
        const val EXTRA_TARGET_URL = "extra_target_url"
        const val BASE_URL = "https://strukku.strukku-id.workers.dev/index.html"

        fun updateAllWidgets(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, StrukKuWidgetProvider::class.java))
            for (id in ids) {
                updateWidget(context, manager, id)
            }
        }

        private fun makeLaunchIntent(context: Context, url: String, reqCode: Int): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_URL, url)
            }
            return PendingIntent.getActivity(
                context,
                reqCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun updateWidget(
            context: Context,
            appWidgetManager: AppWidgetManager,
            appWidgetId: Int
        ) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val balanceText = prefs.getString(KEY_BALANCE, "Buka StrukKu") ?: "Buka StrukKu"

            val views = RemoteViews(context.packageName, R.layout.widget_strukku)
            views.setTextViewText(R.id.widget_balance, balanceText)

            views.setOnClickPendingIntent(
                R.id.widget_header,
                makeLaunchIntent(context, BASE_URL, 100)
            )
            views.setOnClickPendingIntent(
                R.id.btn_widget_expense,
                makeLaunchIntent(context, "$BASE_URL?action=catat&type=pengeluaran", 101)
            )
            views.setOnClickPendingIntent(
                R.id.btn_widget_income,
                makeLaunchIntent(context, "$BASE_URL?action=catat&type=pemasukan", 102)
            )
            views.setOnClickPendingIntent(
                R.id.btn_widget_scan,
                makeLaunchIntent(context, "$BASE_URL?action=scan", 103)
            )

            appWidgetManager.updateAppWidget(appWidgetId, views)
        }
    }
}
