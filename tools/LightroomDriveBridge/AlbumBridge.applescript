on run
	display dialog "Lightroom Classicの「書き出し後」から使うアプリです。初回設定は付属のREADMEを確認してください。" buttons {"OK"} default button "OK"
end run

on open imageFiles
	set bridgeHome to (POSIX path of (path to application support folder from user domain)) & "LightroomDriveBridge/"
	set commandLine to (quoted form of (bridgeHome & ".venv/bin/python")) & " " & (quoted form of (bridgeHome & "bridge.py")) & " --"
	repeat with imageFile in imageFiles
		set commandLine to commandLine & " " & quoted form of (POSIX path of (contents of imageFile))
	end repeat
	display notification ((count of imageFiles) as text) & "枚をGoogleドライブへ送信しています。完了までこのアプリを終了しないでください。" with title "納品フォルダー連携"
	try
		set outcomeText to do shell script commandLine
		display notification outcomeText with title "納品フォルダー連携"
	on error errorText
		display dialog ("Google Drive転送を完了できませんでした。元のJPEGは削除していません。" & return & errorText) buttons {"OK"} default button "OK"
	end try
end open
