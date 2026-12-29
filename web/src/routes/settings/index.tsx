import { SettingsNav } from '@/components/settings/SettingsNav'
import SettingsGeneralPage from './general'

export default function SettingsHubPage() {
    return (
        <>
            <div className="lg:hidden">
                <div className="px-4 pt-4">
                    <SettingsNav mobile />
                </div>
            </div>
            <div className="hidden lg:block">
                <SettingsGeneralPage />
            </div>
        </>
    )
}
