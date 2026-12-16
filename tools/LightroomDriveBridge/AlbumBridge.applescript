on run
	display dialog "レタッチまで終わった案件フォルダーを、このアプリのアイコンにドラッグ＆ドロップしてください。初回設定は付属のREADMEを確認してください。" buttons {"OK"} default button "OK"
end run

on open imageFiles
	set bridgeHome to (POSIX path of (path to application support folder from user domain)) & "LightroomDriveBridge/"
	set commandLine to (quoted form of (bridgeHome & ".venv/bin/python")) & " " & (quoted form of (bridgeHome & "bridge.py")) & " --"
	repeat with imageFile in imageFiles
		set commandLine to commandLine & " " & quoted form of (POSIX path of (contents of imageFile))
	end repeat
	display notification "Googleドライブへ送信しています。完了の通知が出るまでこのアプリを終了しないでください。" with title "納品フォルダー連携"
	try
		set outcomeText to do shell script commandLine
		display notification outcomeText with title "納品フォルダー連携"
	on error errorText
		display dialog ("Google Drive転送を完了できませんでした。元のJPEGは削除していません。" & return & errorText) buttons {"OK"} default button "OK"
	end try
end open
